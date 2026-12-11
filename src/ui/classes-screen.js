import { snapshotBatchReportSelection } from "../services/batch-report-selection.js";
import { appendReportToPdf, reportPdfFailure, reportExceedsA4 } from "./report-pdf-layout.js";
import { createReportDetailControls } from "./report-detail-controls.js";
import { createField, createSelectField, formToObject, recordEdit } from "./form-controls.js";
import { createPhotoPickerField } from "./student-photo-field.js";
import { createStudentAvatar } from "./student-avatar.js";
import { ICONS } from "./icons.js";
import { generateRubricWithAI } from "../services/rubric-ai-service.js";
import { generateStudentReportWithAI } from "../services/report-ai-service.js";
import { analyzeGrowth, calculateReportScoring } from "../services/growth-analysis-service.js";
import {
  openAssessmentImportModal,
  closeWorkspaceAssessmentImport,
  getActiveAssessmentImportContext,
  syncAssessmentImportContext
} from "./assessment-import-modal.js";
import { exportAssessmentSessionToJsonFile } from "../services/assessment-package-service.js";
import { exportAssessmentSessionToExcelFile } from "../services/assessment-xlsx-adapter.js";
import {
  parseStudentExcelFile,
  downloadStudentTemplateExcel
} from "../services/student-xlsx-adapter.js";
import { exportReportScoresToExcel } from "../services/report-score-xlsx-adapter.js";
import {
  exportGrowthScreeningToExcel,
  collectClassGrowthHistory
} from "../services/growth-xlsx-adapter.js";
import { getGeminiApiKey } from "../services/gemini-api-key-storage.js";
import { sharedAiRequestQueue } from "../services/ai-request-queue.js";
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_DISCOVERY_TIMEOUT_MS,
  buildGeminiEndpoint,
  resolveGeminiModel,
  discoverGeminiModels,
  ensureGeminiModelCatalog,
  validateAlternativeModelCandidate,
  getAlternativeModelCandidates,
  getApiKeyCooldown,
  estimateRequiredTokens,
  hasPersistentCatalogStorage
} from "../services/gemini-model-service.js";
import {
  showToast,
  showInfoModal,
  showConfirmModal,
  registerDirtyGuard,
  unregisterDirtyGuard,
  isFormDirty,
  confirmIfDirty
} from "./feedback.js";
import { loadState } from "../storage/storage.js";
import {
  BATCH_STAGES,
  getDiagnosticStageLabel,
  getFriendlyErrorMessage,
  buildAiDiagnosticSnapshot,
  formatAiDiagnosticText,
  isRetryableGeminiHttpStatus,
  getRetryReasonText
} from "../services/ai-diagnostic-service.js";
import {
  createFinalReportPage,
  formatClassName
} from "./final-report-page-builder.js";

function createClassWorkspaceCache() {
  return { activeBatchControllers: new Map(), activeCooldownTimers: new Map(), pendingReports: new Map() };
}

let classWorkspaceCache = createClassWorkspaceCache();
let latestClassesScreenState = null;

function getLatestAssessmentStoreState(fallbackState) {
  try {
    const fresh = loadState();
    if (fresh && (
      (Number.isFinite(Number(fresh._storageRevision)) && Number(fresh._storageRevision) > 0) ||
      (fresh.classes?.length > 0) ||
      (fresh.assessmentDefinitions?.length > 0) ||
      (fresh.assessmentSessions?.length > 0)
    )) {
      return fresh;
    }
  } catch (_) {}
  return latestClassesScreenState || fallbackState || {};
}

export function clearClassWorkspaceUi() {
  closeWorkspaceAssessmentImport();
  for (const controller of classWorkspaceCache.activeBatchControllers.values()) {
    controller.abort();
    if (controller._queueScopeId) sharedAiRequestQueue.cancelScope(controller._queueScopeId);
  }
  for (const timer of classWorkspaceCache.activeCooldownTimers.values()) clearInterval(timer);
  classWorkspaceCache.pendingReports.clear();
  classWorkspaceCache = createClassWorkspaceCache();
  latestClassesScreenState = null;
  currentClassUi = null;
  currentRenderCallback = null;
  currentAppScreen = null;
  lastPushedClassState = null;
  isNavigatingBackInternal = false;
}

function showReportPdfFailure(studentName, stage, cause) {
  const error = reportPdfFailure(studentName, stage, cause);
  void showConfirmModal({
    title: "Ekspor PDF dihentikan",
    message: error.message,
    confirmText: "Mengerti",
    cancelText: "Tutup",
    danger: false
  });
}

async function copyAiDiagnosticWithFeedback(diag, buttonEl) {
  const text = formatAiDiagnosticText(diag);
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    showToast("Diagnostik AI berhasil disalin");
    if (buttonEl) {
      buttonEl.textContent = "✓ Diagnostik Tersalin";
      setTimeout(() => {
        buttonEl.textContent = "📋 Salin Diagnostik AI";
      }, 2500);
    }
  } catch (e) {
    console.error("Gagal menyalin diagnostik:", e);
    void showInfoModal({
      title: "Diagnostik AI",
      message: text,
      buttonText: "Tutup",
      tone: "info"
    });
  }
}

function renderAiDiagnosticBanner(containerEl, diag) {
  if (!containerEl) return;
  containerEl.replaceChildren();
  if (!diag) {
    containerEl.style.display = "none";
    return;
  }
  containerEl.style.display = "block";
  const box = createElement(
    "div",
    "p-3 rounded-lg border border-amber-200 bg-amber-50 text-amber-900 dark:bg-amber-950/40 dark:border-amber-800 dark:text-amber-200 text-xs space-y-2"
  );
  const friendlyText = getFriendlyErrorMessage(
    diag.errorCode,
    diag.errorMessage,
    diag.httpStatus,
    diag.googleStatus,
    diag.googleMessage,
    {
      retryAfterSeconds: diag.retryAfterSeconds ?? diag.lastFailure?.retryAfterSeconds ?? null,
      isQuotaExhausted: Boolean(diag.isQuotaExhausted || diag.lastFailure?.isQuotaExhausted)
    }
  );
  box.append(createElement("p", "font-semibold", friendlyText));

  const detailParts = [];
  const usedModel = diag.actualModel || diag.apiModel || diag.lastFailure?.actualModel || diag.lastFailure?.apiModel;
  if (usedModel) {
    const modeLabel = diag.modelSelectionMode === "manual"
      ? "Manual"
      : (diag.modelSelectionMode === "auto" ? "Otomatis" : "");
    detailParts.push(modeLabel ? `Model: ${usedModel} (${modeLabel})` : `Model: ${usedModel}`);
  }
  if (diag.modelSwitchReason) detailParts.push(diag.modelSwitchReason);
  if (diag.googleReason) detailParts.push(`Reason: ${diag.googleReason}`);
  if (Array.isArray(diag.googleFields) && diag.googleFields.length) {
    detailParts.push(`Fields: ${diag.googleFields.join(", ")}`);
  }
  const retryCount = diag.retryCount ?? diag.lastFailure?.retryCount ?? 0;
  const attemptCount = diag.attemptCount ?? diag.lastFailure?.attemptCount ?? null;
  if (retryCount > 0 && attemptCount != null) {
    detailParts.push(`Percobaan ulang: ${retryCount} (${attemptCount} permintaan)`);
  }
  if (detailParts.length > 0) {
    box.append(createElement("p", "text-subtle text-xs", detailParts.join(" • ")));
  }

  const actionRow = createElement("div", "pt-1 flex items-center justify-between gap-2");
  const copyBtn = createElement(
    "button",
    "btn-tool text-xs text-subtle hover:text-foreground flex items-center gap-1",
    "📋 Salin Diagnostik AI"
  );
  copyBtn.type = "button";
  copyBtn.addEventListener("click", () => {
    void copyAiDiagnosticWithFeedback(diag, copyBtn);
  });
  actionRow.append(copyBtn);
  box.append(actionRow);
  containerEl.append(box);
}


function getPendingKey(studentId, classId, academicYearId, semesterId) {
  return JSON.stringify([
    studentId || "",
    classId || "",
    academicYearId || null,
    semesterId || null
  ]);
}

function deepClone(obj) {
  if (obj === null || typeof obj !== "object") return obj;
  return JSON.parse(JSON.stringify(obj));
}

function validateScoringConfig(config) {
  if (!config || !config.enabled) {
    return { isValid: true, error: null };
  }
  const minStr = String(config.minScore ?? "").trim();
  const maxStr = String(config.maxScore ?? "").trim();
  if (!minStr || !maxStr) {
    return { isValid: false, error: "Rentang konversi tidak boleh kosong. Masukkan nilai minimum dan maksimum." };
  }
  const minNum = Number(minStr);
  const maxNum = Number(maxStr);
  if (!Number.isFinite(minNum) || !Number.isFinite(maxNum)) {
    return { isValid: false, error: "Rentang konversi harus berupa angka." };
  }
  if (minNum < 0 || maxNum > 100 || minNum >= maxNum) {
    return { isValid: false, error: "Rentang konversi tidak valid (0 ≤ minimum < maksimum ≤ 100)." };
  }
  return { isValid: true, error: null, minScore: minNum, maxScore: maxNum };
}

function isDraftUnsaved(currentDraft, savedDraft) {
  if (!currentDraft) return false;
  if (!savedDraft) return true;

  // Primary authority: new schema fields
  const newFields = [
    'strengths',
    'developing',
    'teacherAction',
    'parentSupport',
    'growth',
    'nutritionAdvice',
    'teacherNote'
  ];

  for (const f of newFields) {
    const currentVal = typeof currentDraft[f] === "string" ? currentDraft[f].trim() : "";
    const savedVal = typeof savedDraft[f] === "string" ? savedDraft[f].trim() : "";
    if (currentVal !== savedVal) {
      return true;
    }
  }

  // Fallback: legacy fields for older saved reports
  const legacyFields = [
    'summary',
    'understanding',
    'followUp',
    'homeActivity',
    'attitude'
  ];

  for (const f of legacyFields) {
    const currentVal = typeof currentDraft[f] === "string" ? currentDraft[f].trim() : "";
    const savedVal = typeof savedDraft[f] === "string" ? savedDraft[f].trim() : "";
    if (currentVal !== savedVal) {
      return true;
    }
  }

  // Legacy learning[] comparison only when both drafts are legacy (having learning items)
  const currentLearning = Array.isArray(currentDraft.learning) ? currentDraft.learning : [];
  const savedLearning = Array.isArray(savedDraft.learning) ? savedDraft.learning : [];
  if (currentLearning.length > 0 || savedLearning.length > 0) {
    if (currentLearning.length !== savedLearning.length) return true;
    for (let i = 0; i < currentLearning.length; i++) {
      const cItem = currentLearning[i] || {};
      const sItem = savedLearning[i] || {};
      if (cItem.assessmentSessionId !== sItem.assessmentSessionId) return true;
      if ((cItem.description || "").trim() !== (sItem.description || "").trim()) {
        return true;
      }
    }
  }

  return false;
}

let isClassHistoryListening = false;
let currentClassUi = null;
let currentRenderCallback = null;
let currentAppScreen = null;
let lastPushedClassState = null;
let isNavigatingBackInternal = false;

function pushClassHistory(mode, classId, extra = {}) {
  if (isNavigatingBackInternal) return;
  const stateData = { pjokClass: { mode, classId, ...extra } };
  lastPushedClassState = stateData;
  try {
    if (typeof window !== "undefined" && window.history?.pushState) {
      window.history.pushState(stateData, "");
    }
  } catch (_) {}
}

function initClassHistoryListener() {
  if (isClassHistoryListening || typeof window === "undefined") return;
  isClassHistoryListening = true;

  window.addEventListener("beforeunload", (e) => {
    if (isFormDirty()) {
      e.preventDefault();
      e.returnValue = "Ada perubahan yang belum disimpan.";
      return "Ada perubahan yang belum disimpan.";
    }
  });

  window.addEventListener("popstate", () => {
    if (currentAppScreen && currentAppScreen !== "classes") {
      return;
    }

    if (!currentClassUi) return;

    if (isFormDirty()) {
      const ok = window.confirm("Ada perubahan yang belum disimpan.\n\nKeluar tanpa menyimpan?");
      if (!ok) {
        if (lastPushedClassState && window.history?.pushState) {
          try {
            window.history.pushState(lastPushedClassState, "");
          } catch (_) {}
        }
        return;
      }
      unregisterDirtyGuard();
    }

    const currentMode = currentClassUi.mode;
    isNavigatingBackInternal = true;
    try {
      if (currentMode === "scoring") {
        currentClassUi.activeAssessmentSessionId = null;
        currentClassUi.mode = "detail";
        currentClassUi.activeTab = "assessments";
        currentRenderCallback?.();
      } else if (currentMode === "report-student") {
        currentClassUi.reportStudentId = null;
        currentClassUi.mode = "detail";
        currentClassUi.activeTab = "reports";
        currentRenderCallback?.();
      } else if (currentMode === "growth") {
        currentClassUi.mode = "detail";
        currentRenderCallback?.();
      } else if (currentMode === "create-assessment") {
        currentClassUi.mode = "detail";
        currentRenderCallback?.();
      } else if (currentMode === "detail" || currentClassUi.selectedClassId) {
        currentClassUi.selectedClassId = null;
        currentClassUi.mode = "list";
        currentRenderCallback?.();
      }
    } finally {
      isNavigatingBackInternal = false;
    }
  });
}

function createElement(tagName, className, textContent) {
  const element = document.createElement(tagName);
  if (className) {
    element.className = className;
  }
  if (textContent !== undefined && textContent !== null) {
    element.textContent = textContent;
  }
  return element;
}

export function renderClassesScreen(state, actions) {
  latestClassesScreenState = state;
  const { activeBatchControllers, activeCooldownTimers, pendingReports } = classWorkspaceCache;
  const workspaceSignal = actions?.workspaceSignal;
  function clearClassCooldownTimer(classId) {
    const timer = activeCooldownTimers.get(classId);
    if (timer) clearInterval(timer);
    activeCooldownTimers.delete(classId);
  }
  const screen = createElement("main", "screen wide-screen classes-hub-screen");

  const classUi = state?.uiState?.classes || {
    selectedClassId: null,
    mode: "list",
    activeTab: "students",
    activeAssessmentSessionId: null,
    activeAssessmentStudentIndex: 0,
    activeAssessmentItemIndex: 0,
    studentSearchQuery: "",
    reportStudentId: null,
    reportSelection: {
      assessmentSessionIds: [],
      growthRecordIds: [],
      observationIds: []
    }
  };

  if (!classUi.reportSelection) {
    classUi.reportSelection = {
      assessmentSessionIds: [],
      growthRecordIds: [],
      observationIds: []
    };
  }
  if (!Array.isArray(classUi.reportSelection.assessmentSessionIds)) {
    classUi.reportSelection.assessmentSessionIds = [];
  }
  if (!Array.isArray(classUi.reportSelection.growthRecordIds)) {
    classUi.reportSelection.growthRecordIds = [];
  }
  if (!Array.isArray(classUi.reportSelection.observationIds)) {
    classUi.reportSelection.observationIds = [];
  }
  if (!classUi.classStatusFilter) {
    classUi.classStatusFilter = "active";
  }

  let showAddClassModal = false;
  let showAddStudentModal = false;
  let showClassSettingsModal = false;

  currentClassUi = classUi;
  currentAppScreen = state?.currentScreen || "classes";
  initClassHistoryListener();

  const container = createElement("div", "classes-hub-container");
  screen.append(container);

  function reconcileImportModalContext(activeState) {
    const activeImport = getActiveAssessmentImportContext();
    if (!activeImport) return;
    const currentWorkspaceId = actions?.workspaceId ?? null;
    const targetExists = (activeState?.classes || []).some((c) => c.id === activeImport.classId);
    if (
      workspaceSignal?.aborted ||
      activeImport.workspaceId !== currentWorkspaceId ||
      classUi.mode !== "detail" ||
      classUi.selectedClassId !== activeImport.classId ||
      !targetExists
    ) {
      closeWorkspaceAssessmentImport();
    } else {
      syncAssessmentImportContext();
    }
  }

  function render() {
    if (workspaceSignal?.aborted) {
      closeWorkspaceAssessmentImport();
      return;
    }
    const freshState = loadState();
    if (freshState) {
      Object.assign(state, freshState);
    }
    latestClassesScreenState = state;
    reconcileImportModalContext(state);
    currentRenderCallback = render;
    container.replaceChildren();

    if (classUi.mode === "growth" && classUi.selectedClassId) {
      renderClassGrowthScreening(classUi.selectedClassId);
    } else if (classUi.mode === "create-assessment" && classUi.selectedClassId) {
      renderCreateAssessmentView(classUi.selectedClassId);
    } else if (classUi.mode === "scoring" && classUi.selectedClassId && classUi.activeAssessmentSessionId) {
      renderScoringWorkflowView(classUi.selectedClassId, classUi.activeAssessmentSessionId);
    } else if (classUi.mode === "report-student" && classUi.selectedClassId && classUi.reportStudentId) {
      renderStudentResultsReportView(classUi.selectedClassId, classUi.reportStudentId);
    } else if (classUi.selectedClassId) {
      renderClassDetail(classUi.selectedClassId);
    } else {
      classUi.mode = "list";
      classUi.selectedClassId = null;
      classUi.activeAssessmentSessionId = null;
      classUi.reportStudentId = null;
      renderClassList();
    }
  }

  function openClassDetail(classId) {
    if (!confirmIfDirty()) return;
    classUi.selectedClassId = classId;
    classUi.mode = "detail";
    pushClassHistory("detail", classId);
    render();
  }

  function openGrowthScreening(classId) {
    if (!confirmIfDirty()) return;
    classUi.selectedClassId = classId;
    classUi.mode = "growth";
    pushClassHistory("growth", classId);
    render();
  }

  function openCreateAssessment(classId) {
    if (!confirmIfDirty()) return;
    classUi.selectedClassId = classId;
    classUi.mode = "create-assessment";
    pushClassHistory("create-assessment", classId);
    render();
  }

  function openScoring(classId, sessionId) {
    if (!confirmIfDirty()) return;
    classUi.selectedClassId = classId;
    classUi.activeAssessmentSessionId = sessionId;
    classUi.activeAssessmentStudentIndex = 0;
    classUi.activeAssessmentItemIndex = 0;
    classUi.mode = "scoring";
    pushClassHistory("scoring", classId, { sessionId });
    render();
  }

  function openStudentReport(classId, studentId) {
    if (!confirmIfDirty()) return;
    if (classUi.reportStudentId !== studentId) {
      classUi.reportSelection = {
        assessmentSessionIds: [],
        growthRecordIds: [],
        observationIds: []
      };
    }
    classUi.selectedClassId = classId;
    classUi.reportStudentId = studentId;
    classUi.mode = "report-student";
    pushClassHistory("report-student", classId, { studentId });
    render();
  }

  function navigateBackToClassList() {
    if (!confirmIfDirty()) return;
    if (typeof window !== "undefined" && window.history.state?.pjokClass) {
      window.history.back();
    } else {
      classUi.selectedClassId = null;
      classUi.mode = "list";
      classUi.activeAssessmentSessionId = null;
      render();
    }
  }

  function navigateBackToClassDetail(targetTab = null, skipDirtyCheck = false) {
    if (!skipDirtyCheck && isFormDirty()) {
      if (!confirmIfDirty()) return;
    } else {
      unregisterDirtyGuard();
    }

    if (typeof window !== "undefined" && window.history.state?.pjokClass) {
      if (targetTab) {
        classUi.activeTab = targetTab;
      }
      window.history.back();
    } else {
      classUi.mode = "detail";
      if (targetTab) {
        classUi.activeTab = targetTab;
      }
      render();
    }
  }

  function navigateBackFromScoring() {
    if (typeof window !== "undefined" && window.history.state?.pjokClass) {
      window.history.back();
    } else {
      classUi.activeAssessmentSessionId = null;
      classUi.mode = "detail";
      classUi.activeTab = "assessments";
      render();
    }
  }

  function navigateBackFromStudentReport() {
    if (!confirmIfDirty()) return;
    if (typeof window !== "undefined" && window.history.state?.pjokClass) {
      window.history.back();
    } else {
      classUi.reportStudentId = null;
      classUi.mode = "detail";
      classUi.activeTab = "reports";
      render();
    }
  }

  function renderClassList() {
    const header = createElement("header", "screen-header-row");
    const titleGroup = createElement("div");
    const eyebrow = createElement("p", "eyebrow");
    eyebrow.append(ICONS.book(15), document.createTextNode(" Pusat Mengajar & Kelas"));
    titleGroup.append(eyebrow, createElement("h1", "screen-title", "Daftar Kelas"));
    titleGroup.append(
      createElement(
        "p",
        "screen-copy",
        "Pilih kelas untuk langsung mulai mengajar di lapangan atau kelola siswa."
      )
    );

    const addBtn = createElement("button", "btn-tool btn-tool-primary compact-action");
    addBtn.type = "button";
    addBtn.append(ICONS.plus(16), document.createTextNode(" Tambah Kelas"));
    addBtn.addEventListener("click", () => {
      showAddClassModal = true;
      render();
    });

    header.append(titleGroup, addBtn);
    container.append(header);

    const classes = state.classes || [];
    const activeClasses = classes.filter((c) => c.status !== "archived");
    const archivedClasses = classes.filter((c) => c.status === "archived");

    const currentFilter = classUi.classStatusFilter === "archived" ? "archived" : "active";
    const filteredClasses = currentFilter === "archived" ? archivedClasses : activeClasses;

    // Filter subnav tabs: Aktif / Diarsipkan
    const filterRow = createElement("div", "subnav-tabs-row class-list-filter-row");
    const activeFilterBtn = createElement(
      "button",
      `subnav-tab ${currentFilter === "active" ? "is-active" : ""}`,
      `Kelas Aktif (${activeClasses.length})`
    );
    activeFilterBtn.type = "button";
    activeFilterBtn.addEventListener("click", () => {
      classUi.classStatusFilter = "active";
      render();
    });

    const archivedFilterBtn = createElement(
      "button",
      `subnav-tab ${currentFilter === "archived" ? "is-active" : ""}`,
      `Diarsipkan (${archivedClasses.length})`
    );
    archivedFilterBtn.type = "button";
    archivedFilterBtn.addEventListener("click", () => {
      classUi.classStatusFilter = "archived";
      render();
    });

    filterRow.append(activeFilterBtn, archivedFilterBtn);
    container.append(filterRow);

    if (filteredClasses.length === 0) {
      const emptyCard = createElement("div", "empty-state-card");
      if (currentFilter === "archived") {
        emptyCard.append(
          createElement("p", "empty-copy", "Tidak ada kelas yang diarsipkan."),
          createElement("p", "screen-copy", "Kelas yang diarsipkan akan muncul di sini dan dapat dipulihkan kapan saja.")
        );
      } else {
        emptyCard.append(
          createElement("p", "empty-copy", "Belum ada kelas aktif yang terdaftar."),
          createElement("p", "screen-copy", "Klik tombol 'Tambah Kelas' di atas untuk memulai.")
        );
      }
      container.append(emptyCard);

      if (showAddClassModal) {
        container.append(renderAddClassModal());
      }
      return;
    }

    const tags = state.studentTags || [];
    const healthTagIds = new Set(
      tags
        .filter((t) => {
          const n = (t.name || "").toLowerCase();
          return n.includes("asma") || n.includes("cedera") || n.includes("perhatian") || n.includes("sakit") || n.includes("khusus");
        })
        .map((t) => t.id)
    );

    const grid = createElement("div", "class-cards-grid");

    filteredClasses.forEach((c) => {
      const classStudents = (state.students || []).filter((s) => s.classId === c.id);
      const activeSession = (state.sessions || []).find((sess) => sess.classId === c.id && (sess.status === "active" || sess.status === "paused"));
      const isArchived = c.status === "archived";

      const attentionCount = classStudents.filter((st) => {
        return (Array.isArray(st.tagIds) && st.tagIds.some((id) => healthTagIds.has(id))) || (st.noteIds && st.noteIds.length > 0);
      }).length;

      const card = createElement("article", `class-summary-card ${isArchived ? "class-card-archived opacity-90" : ""}`);
      card.addEventListener("click", () => {
        openClassDetail(c.id);
      });

      const topRow = createElement("div", "class-card-top");
      const titleWrap = createElement("div");
      const gradeText = c.grade || c.gradeLevel || "-";
      titleWrap.append(
        createElement("h2", "class-card-name", c.name),
        createElement("p", "class-card-meta", `Tingkat ${gradeText} • ${classStudents.length} Siswa ${c.homeroomTeacher ? `• Wali: ${c.homeroomTeacher}` : ""}`)
      );

      if (isArchived) {
        const badge = createElement("span", "session-status-badge status-archived", "📦 Diarsipkan");
        topRow.append(titleWrap, badge);
      } else if (activeSession) {
        const badge = createElement("span", "session-status-badge status-active", "● Sesi Berjalan");
        topRow.append(titleWrap, badge);
      } else {
        topRow.append(titleWrap);
      }
      card.append(topRow);

      if (attentionCount > 0 && !isArchived) {
        const warnBadge = createElement("div", "class-attention-row", `⚠️ ${attentionCount} siswa memiliki catatan kesehatan khusus`);
        card.append(warnBadge);
      }

      // Action Buttons
      const actionsRow = createElement("div", "class-card-actions");
      if (isArchived) {
        const openBtn = createElement("button", "btn-tool btn-open-class-card");
        openBtn.type = "button";
        openBtn.append(ICONS.users(16), document.createTextNode(" Buka Kelas"));
        openBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          openClassDetail(c.id);
        });

        const restoreBtn = createElement("button", "primary-action");
        restoreBtn.type = "button";
        restoreBtn.append(document.createTextNode("♻️ Pulihkan"));
        restoreBtn.addEventListener("click", async (e) => {
          e.stopPropagation();
          if (actions?.restoreClass) {
            let res = actions.restoreClass(c.id);
            if (res?.then) res = await res;
            if (!res || res.success === false) {
              return;
            }
          }
          render();
        });

        actionsRow.append(openBtn, restoreBtn);
      } else {
        const startBtn = createElement("button", "primary-action btn-start-session-card");
        startBtn.type = "button";
        startBtn.append(ICONS.play(18), document.createTextNode(activeSession ? " Lanjutkan Sesi" : " Mulai Sesi"));
        startBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          if (actions?.quickStartClassSession) {
            actions.quickStartClassSession(c.id);
          }
        });

        const openBtn = createElement("button", "btn-tool btn-open-class-card");
        openBtn.type = "button";
        openBtn.append(ICONS.users(16), document.createTextNode(" Buka Kelas"));
        openBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          openClassDetail(c.id);
        });

        actionsRow.append(startBtn, openBtn);
      }
      card.append(actionsRow);

      grid.append(card);
    });

    container.append(grid);

    // Modal Add Class
    if (showAddClassModal) {
      container.append(renderAddClassModal());
    }
  }

  function renderClassDetail(classId) {
    const classRoom = (state.classes || []).find((c) => c.id === classId);
    if (!classRoom) {
      classUi.selectedClassId = null;
      classUi.mode = "list";
      render();
      return;
    }

    const classStudents = (state.students || []).filter((s) => s.classId === classId);
    const classSessions = (state.sessions || []).filter((sess) => sess.classId === classId);

    // Header with back button
    const backBtn = createElement("button", "btn-back-nav");
    backBtn.type = "button";
    backBtn.append(document.createTextNode("← Kembali ke Daftar Kelas"));
    backBtn.addEventListener("click", () => {
      navigateBackToClassList();
    });
    container.append(backBtn);

    const isArchived = classRoom.status === "archived";
    const header = createElement("header", "class-detail-header");
    const titleGroup = createElement("div");
    const gradeText = classRoom.grade || classRoom.gradeLevel || "-";
    const titleRow = createElement("div", "class-detail-title-row flex items-center gap-2 flex-wrap");
    titleRow.append(createElement("h1", "screen-title", classRoom.name));
    if (isArchived) {
      titleRow.append(createElement("span", "session-status-badge status-archived", "📦 Diarsipkan"));
    }
    titleGroup.append(
      titleRow,
      createElement(
        "p",
        "screen-copy",
        `Tingkat ${gradeText} • Total ${classStudents.length} Siswa • ${classSessions.length} Sesi Terlaksana${classRoom.homeroomTeacher ? ` • Wali: ${classRoom.homeroomTeacher}` : ""}${classRoom.academicYear ? ` • TA: ${classRoom.academicYear}` : ""}`
      )
    );

    if (isArchived) {
      const archiveBanner = createElement(
        "div",
        "class-attention-row",
        "📦 Kelas ini berstatus Diarsipkan. Jadwal dinonaktifkan. Data siswa, asesmen, dan laporan tetap tersimpan aman. Gunakan 'Pengaturan Kelas' untuk memulihkan kelas."
      );
      titleGroup.append(archiveBanner);
    }

    // Big Primary Start Session CTA
    const mainStartBtn = createElement("button", "primary-action btn-detail-start-session");
    mainStartBtn.type = "button";
    mainStartBtn.append(ICONS.play(18), document.createTextNode(" Mulai Sesi Mengajar Kelas Ini"));
    mainStartBtn.addEventListener("click", () => {
      if (actions?.quickStartClassSession) {
        actions.quickStartClassSession(classRoom.id);
      }
    });

    // Secondary Admin Toolbar
    const adminCluster = createElement("div", "class-admin-cluster");
    const createAssessBtn = createElement("button", "btn-tool btn-tool-primary");
    createAssessBtn.type = "button";
    createAssessBtn.append(ICONS.plus(15), document.createTextNode(" Tambah Asesmen"));
    createAssessBtn.addEventListener("click", () => {
      openCreateAssessment(classRoom.id);
    });

    const growthScreeningBtn = createElement("button", "btn-tool");
    growthScreeningBtn.type = "button";
    growthScreeningBtn.append(ICONS.chart(15), document.createTextNode(" Pemeriksaan Pertumbuhan"));
    growthScreeningBtn.addEventListener("click", () => {
      openGrowthScreening(classRoom.id);
    });

    const addStudentBtn = createElement("button", "btn-tool");
    addStudentBtn.type = "button";
    addStudentBtn.append(ICONS.plus(15), document.createTextNode(" Tambah Siswa"));
    addStudentBtn.addEventListener("click", () => {
      showAddStudentModal = true;
      render();
    });

    const settingsClassBtn = createElement("button", "btn-tool");
    settingsClassBtn.type = "button";
    settingsClassBtn.append(ICONS.settings(15), document.createTextNode(" Pengaturan Kelas"));
    settingsClassBtn.addEventListener("click", () => {
      showClassSettingsModal = true;
      render();
    });

    adminCluster.append(createAssessBtn, growthScreeningBtn, addStudentBtn, settingsClassBtn);
    header.append(titleGroup, mainStartBtn, adminCluster);
    container.append(header);

    const classAssessments = (state.assessmentSessions || []).filter((as) => as.classId === classRoom.id);

    // Tab Switcher
    const tabsRow = createElement("div", "subnav-tabs-row");
    const tabStudents = createElement(
      "button",
      `subnav-tab ${classUi.activeTab === "students" ? "is-active" : ""}`,
      `Daftar Siswa (${classStudents.length})`
    );
    tabStudents.type = "button";
    tabStudents.addEventListener("click", () => {
      classUi.activeTab = "students";
      render();
    });

    const tabAssessments = createElement(
      "button",
      `subnav-tab ${classUi.activeTab === "assessments" ? "is-active" : ""}`,
      `Asesmen (${classAssessments.length})`
    );
    tabAssessments.type = "button";
    tabAssessments.addEventListener("click", () => {
      classUi.activeTab = "assessments";
      render();
    });

    const tabReports = createElement(
      "button",
      `subnav-tab ${classUi.activeTab === "reports" ? "is-active" : ""}`,
      "Hasil & Laporan"
    );
    tabReports.type = "button";
    tabReports.addEventListener("click", () => {
      classUi.activeTab = "reports";
      render();
    });

    const tabSessions = createElement(
      "button",
      `subnav-tab ${classUi.activeTab === "sessions" ? "is-active" : ""}`,
      `Riwayat Sesi (${classSessions.length})`
    );
    tabSessions.type = "button";
    tabSessions.addEventListener("click", () => {
      classUi.activeTab = "sessions";
      render();
    });

    tabsRow.append(tabStudents, tabAssessments, tabReports, tabSessions);
    container.append(tabsRow);

    if (classUi.activeTab === "students") {
      renderClassStudentsList(classStudents, classRoom);
    } else if (classUi.activeTab === "assessments") {
      renderClassAssessmentsList(classAssessments, classRoom, classStudents);
    } else if (classUi.activeTab === "reports") {
      renderClassResultsCenter(classRoom, classStudents);
    } else {
      renderClassSessionsList(classSessions, classRoom);
    }

    if (showAddStudentModal) {
      container.append(renderAddStudentModal(classRoom));
    }
    if (showClassSettingsModal) {
      container.append(renderClassSettingsModal(classRoom));
    }
  }

  function renderClassStudentsList(students, classRoom) {
    const searchBar = createElement("div", "search-filter-bar");
    const searchInput = document.createElement("input");
    searchInput.type = "search";
    searchInput.className = "search-input";
    searchInput.placeholder = "Cari nama atau NIS siswa...";
    searchInput.value = classUi.studentSearchQuery || "";
    searchInput.addEventListener("input", (e) => {
      classUi.studentSearchQuery = e.target.value.toLowerCase();
      renderClassStudentsCards();
    });
    searchBar.append(searchInput);
    container.append(searchBar);

    const listContainer = createElement("div", "class-students-container");
    container.append(listContainer);

    function renderClassStudentsCards() {
      listContainer.replaceChildren();

      const filtered = students.filter((s) => {
        if (!classUi.studentSearchQuery) return true;
        return (
          (s.name || "").toLowerCase().includes(classUi.studentSearchQuery) ||
          (s.studentNumber || "").toLowerCase().includes(classUi.studentSearchQuery)
        );
      });

      if (filtered.length === 0) {
        listContainer.append(createElement("p", "empty-copy", "Tidak ada siswa yang cocok."));
        return;
      }

      const grid = createElement("div", "students-grid");
      filtered.forEach((student) => {
        const card = createElement("article", "student-card-item");
        card.setAttribute("role", "button");
        card.tabIndex = 0;
        card.addEventListener("click", () => actions.openStudentDetail(student.id));

        const infoRow = createElement("div", "student-card-main");
        const avatar = createStudentAvatar(student, 46);

        const textCol = createElement("div", "student-card-meta");
        const nameEl = createElement("strong", "student-card-name", student.name);
        const subEl = createElement("span", "student-card-sub", `NIS: ${student.studentNumber || "-"} • ${student.gender === "female" ? "Perempuan" : (student.gender === "male" ? "Laki-laki" : "-")}`);

        textCol.append(nameEl, subEl);

        // Tags
        const tags = (student.tagIds || [])
          .map((id) => (state.studentTags || []).find((t) => t.id === id))
          .filter(Boolean);

        if (tags.length > 0) {
          const tagRow = createElement("div", "student-tags-row");
          tags.forEach((t) => {
            const pill = createElement("span", "student-tag-pill", t.name);
            pill.style.backgroundColor = t.color ? `${t.color}25` : "#e2e8f0";
            pill.style.color = t.color || "#334155";
            tagRow.append(pill);
          });
          textCol.append(tagRow);
        }

        infoRow.append(avatar, textCol);

        // Actions on student
        const actionsCol = createElement("div", "student-card-actions");
        const profileBtn = createElement("button", "btn-tool", "Lihat Profil");
        profileBtn.type = "button";
        profileBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          actions.openStudentDetail(student.id);
        });

        actionsCol.append(profileBtn);
        card.append(infoRow, actionsCol);
        grid.append(card);
      });

      listContainer.append(grid);
    }

    renderClassStudentsCards();
  }

  function renderClassSessionsList(sessions, classRoom) {
    if (sessions.length === 0) {
      container.append(createElement("p", "empty-copy", "Belum ada sesi mengajar yang dilaksanakan untuk kelas ini."));
      return;
    }

    const list = createElement("div", "sessions-history-list");
    sessions.forEach((sess) => {
      const card = createElement("article", "session-history-card");

      const topRow = createElement("div", "session-hist-top");
      const title = createElement("strong", "session-hist-title", `Sesi ${sess.sessionNumber || "1"}: ${sess.topic || "Pembelajaran Lapangan"}`);
      const statusBadge = createElement("span", `session-status-badge status-${sess.status}`, sess.status);
      topRow.append(title, statusBadge);

      const meta = createElement(
        "p",
        "session-hist-meta",
        `📅 ${sess.date || "-"} • ⏰ ${sess.startTime || "-"} • 📍 ${sess.location || "Lapangan"}`
      );

      const btn = createElement("button", "btn-tool btn-tool-primary", "Buka Sesi");
      btn.type = "button";
      btn.addEventListener("click", () => {
        if (actions?.selectSession) {
          actions.selectSession(sess.id);
        }
      });

      card.append(topRow, meta, btn);
      list.append(card);
    });

    container.append(list);
  }

  function renderClassResultsCenter(classRoom, students) {
    if (!classUi.batchState) {
      classUi.batchState = {
        isBatchGenerating: false,
        currentStudentIndex: 0,
        totalStudents: 0,
        currentStudentName: "",
        successCount: 0,
        failedCount: 0,
        skippedCount: 0,
        unprocessedCount: 0,
        failedStudentIds: [],
        unprocessedStudentIds: [],
        batchStudentIds: [],
        statusSummary: null,
        studentStatuses: {},
        diagnostic: null
      };
    }
    if (!classUi.batchReportSelection) {
      classUi.batchReportSelection = {
        assessmentSessionIds: [],
        includeGrowth: false,
        includeObservations: false
      };
    }
    if (!Array.isArray(classUi.batchReportSelection.assessmentSessionIds)) {
      classUi.batchReportSelection.assessmentSessionIds = [];
    }

    const header = createElement("div", "results-center-header space-y-1 mb-4");
    header.append(
      createElement("h2", "sub-title font-bold text-base", "Hasil & Laporan"),
      createElement(
        "p",
        "text-subtle text-xs",
        "Lihat seluruh hasil asesmen, pertumbuhan, dan observasi siswa dalam satu tempat. Pilih sumber data dan buat draf laporan AI sekaligus."
      )
    );
    container.append(header);

    // ==========================================
    // BATCH AI REPORT GENERATION CONTROL PANEL
    // ==========================================
    const batchPanel = createElement("section", "batch-report-panel bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 mb-6 shadow-sm space-y-4");

    const batchHeader = createElement("div", "flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b pb-3 border-slate-100 dark:border-slate-800");
    const headerTitleGroup = createElement("div");
    headerTitleGroup.append(
      createElement("h3", "font-bold text-base text-slate-900 dark:text-slate-100 flex items-center gap-2", "✨ Generate Semua Laporan AI Siswa"),
      createElement("p", "text-subtle text-xs mt-0.5", "Buat draf narasi laporan AI untuk seluruh siswa di kelas ini secara berurutan.")
    );
    batchHeader.append(headerTitleGroup);

    // Class Source Configuration Controls
    const sourceConfigBox = createElement("div", "space-y-3 bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg text-xs");
    sourceConfigBox.append(
      createElement("p", "font-semibold text-slate-800 dark:text-slate-200", "Sumber Data Laporan Kelas:")
    );

    const classSessions = (state.assessmentSessions || []).filter((as) => as.classId === classRoom.id);
    const validSessionIdSet = new Set(classSessions.map((as) => as.id));
    if (Array.isArray(classUi.batchReportSelection.assessmentSessionIds) && classUi.batchReportSelection.assessmentSessionIds.length > 0) {
      classUi.batchReportSelection.assessmentSessionIds = classUi.batchReportSelection.assessmentSessionIds.filter(
        (id) => validSessionIdSet.has(id)
      );
    }
    if (classSessions.length === 0) {
      sourceConfigBox.append(createElement("p", "text-subtle italic", "Belum ada sesi asesmen di kelas ini."));
    } else {
      const sessList = createElement("div", "flex flex-wrap gap-3 mt-1");
      classSessions.forEach((sess) => {
        const isChecked = (classUi.batchReportSelection.assessmentSessionIds || []).includes(sess.id);
        const lbl = createElement("label", "flex items-center gap-1.5 cursor-pointer font-medium text-slate-700 dark:text-slate-300");
        const chk = document.createElement("input");
        chk.type = "checkbox";
        chk.className = "report-source-check";
        chk.checked = isChecked;
        chk.disabled = classUi.batchState.isBatchGenerating;
        chk.addEventListener("change", (e) => {
          if (!classUi.batchReportSelection.assessmentSessionIds) {
            classUi.batchReportSelection.assessmentSessionIds = [];
          }
          if (e.target.checked) {
            if (!classUi.batchReportSelection.assessmentSessionIds.includes(sess.id)) {
              classUi.batchReportSelection.assessmentSessionIds.push(sess.id);
            }
          } else {
            classUi.batchReportSelection.assessmentSessionIds = classUi.batchReportSelection.assessmentSessionIds.filter(
              (id) => id !== sess.id
            );
          }
          renderCards();
        });
        lbl.append(chk, document.createTextNode(sess.title || `Pertemuan ${sess.sessionNumber}`));
        sessList.append(lbl);
      });
      sourceConfigBox.append(sessList);
    }

    const extraOptionsWrap = createElement("div", "flex flex-wrap gap-4 pt-2 border-t border-slate-200/60 dark:border-slate-700/60 mt-2");
    
    const growthLbl = createElement("label", "flex items-center gap-1.5 cursor-pointer font-medium text-slate-700 dark:text-slate-300");
    const growthChk = document.createElement("input");
    growthChk.type = "checkbox";
    growthChk.className = "report-source-check";
    growthChk.checked = Boolean(classUi.batchReportSelection?.includeGrowth);
    growthChk.disabled = classUi.batchState.isBatchGenerating;
    growthChk.addEventListener("change", (e) => {
      if (!classUi.batchReportSelection) classUi.batchReportSelection = {};
      classUi.batchReportSelection.includeGrowth = e.target.checked;
    });
    growthLbl.append(growthChk, document.createTextNode("Sertakan Pertumbuhan Fisik"));

    const obsLbl = createElement("label", "flex items-center gap-1.5 cursor-pointer font-medium text-slate-700 dark:text-slate-300");
    const obsChk = document.createElement("input");
    obsChk.type = "checkbox";
    obsChk.className = "report-source-check";
    obsChk.checked = Boolean(classUi.batchReportSelection?.includeObservations);
    obsChk.disabled = classUi.batchState.isBatchGenerating;
    obsChk.addEventListener("change", (e) => {
      if (!classUi.batchReportSelection) classUi.batchReportSelection = {};
      classUi.batchReportSelection.includeObservations = e.target.checked;
    });
    obsLbl.append(obsChk, document.createTextNode("Sertakan Catatan Sikap & Observasi"));

    extraOptionsWrap.append(growthLbl, obsLbl);
    sourceConfigBox.append(extraOptionsWrap);
    sourceConfigBox.append(createReportDetailControls(classUi.batchReportDetails, (options) => {
      classUi.batchReportDetails = options;
    }, classUi.batchState.isBatchGenerating));

    // Scoring Conversion Configuration Controls
    const scoringConfigBox = createElement("div", "pt-2 border-t border-slate-200/60 dark:border-slate-700/60 mt-2 space-y-2");
    
    if (!classUi.batchScoringConfig) {
      classUi.batchScoringConfig = { enabled: false, minScore: 75, maxScore: 92 };
    }

    const scoreConvRow = createElement("div", "flex items-center justify-between flex-wrap gap-2");
    const scoreConvLbl = createElement("label", "flex items-center gap-1.5 cursor-pointer font-medium text-slate-700 dark:text-slate-300");
    const scoreConvChk = document.createElement("input");
    scoreConvChk.type = "checkbox";
    scoreConvChk.className = "report-source-check";
    scoreConvChk.checked = Boolean(classUi.batchScoringConfig.enabled);
    scoreConvChk.disabled = classUi.batchState.isBatchGenerating;
    scoreConvLbl.append(scoreConvChk, document.createTextNode("Gunakan konversi nilai rapor"));

    const inputsWrap = createElement("div", "flex items-center gap-2 text-xs");
    inputsWrap.style.display = classUi.batchScoringConfig.enabled ? "flex" : "none";

    const minLbl = createElement("span", "text-subtle", "Min:");
    const minInput = document.createElement("input");
    minInput.type = "number";
    minInput.className = "input-text text-xs w-16 px-1.5 py-0.5";
    minInput.min = "0";
    minInput.max = "100";
    minInput.value = classUi.batchScoringConfig.minScore ?? 75;
    minInput.disabled = classUi.batchState.isBatchGenerating;
    const batchValidationErrorEl = createElement("p", "text-red-600 dark:text-red-400 text-xs font-semibold mt-1");
    batchValidationErrorEl.style.display = "none";

    let runBatchBtn;

    function updateBatchValidation() {
      if (!runBatchBtn) return;
      const val = validateScoringConfig(classUi.batchScoringConfig);
      if (val.isValid) {
        batchValidationErrorEl.style.display = "none";
        batchValidationErrorEl.textContent = "";
        runBatchBtn.disabled = classUi.batchState.isBatchGenerating;
        if (classUi.batchState.isBatchGenerating) {
          runBatchBtn.classList.add("opacity-50", "cursor-not-allowed");
        } else {
          runBatchBtn.classList.remove("opacity-50", "cursor-not-allowed");
        }
      } else {
        batchValidationErrorEl.style.display = "block";
        batchValidationErrorEl.textContent = "⚠️ " + val.error;
        runBatchBtn.disabled = true;
        runBatchBtn.classList.add("opacity-50", "cursor-not-allowed");
      }
    }

    minInput.addEventListener("input", (e) => {
      classUi.batchScoringConfig.minScore = e.target.value;
      updateBatchValidation();
    });

    const maxLbl = createElement("span", "text-subtle", "Maks:");
    const maxInput = document.createElement("input");
    maxInput.type = "number";
    maxInput.className = "input-text text-xs w-16 px-1.5 py-0.5";
    maxInput.min = "0";
    maxInput.max = "100";
    maxInput.value = classUi.batchScoringConfig.maxScore ?? 92;
    maxInput.disabled = classUi.batchState.isBatchGenerating;
    maxInput.addEventListener("input", (e) => {
      classUi.batchScoringConfig.maxScore = e.target.value;
      updateBatchValidation();
    });

    scoreConvChk.addEventListener("change", (e) => {
      classUi.batchScoringConfig.enabled = e.target.checked;
      inputsWrap.style.display = e.target.checked ? "flex" : "none";
      updateBatchValidation();
    });

    inputsWrap.append(minLbl, minInput, maxLbl, maxInput);
    scoreConvRow.append(scoreConvLbl, inputsWrap);
    scoringConfigBox.append(scoreConvRow, batchValidationErrorEl);
    sourceConfigBox.append(scoringConfigBox);

    batchPanel.append(batchHeader, sourceConfigBox);

    // Action Row
    const batchActionRow = createElement("div", "flex flex-wrap items-center gap-3");

    runBatchBtn = createElement("button", "primary-action compact-action", "✨ Generate Semua Laporan");
    runBatchBtn.type = "button";
    runBatchBtn.disabled = classUi.batchState.isBatchGenerating;
    if (classUi.batchState.isBatchGenerating) {
      runBatchBtn.classList.add("opacity-50", "cursor-not-allowed");
    }

    updateBatchValidation();

    runBatchBtn.addEventListener("click", () => {
      runBatchReportGeneration(students, { isRetry: false, isResume: false });
    });

    batchActionRow.append(runBatchBtn);

    if (classUi.batchState.isBatchGenerating) {
      const cancelBatchBtn = createElement("button", "btn-tool text-xs text-red-700 dark:text-red-300 border-red-300 dark:border-red-800", "⏹ Batalkan Batch");
      cancelBatchBtn.type = "button";
      cancelBatchBtn.addEventListener("click", () => {
        const controller = activeBatchControllers.get(classRoom.id);
        if (controller) {
          controller.abort();
          if (controller._queueScopeId) {
            sharedAiRequestQueue.cancelScope(controller._queueScopeId);
          }
        }
        cancelBatchBtn.disabled = true;
        cancelBatchBtn.textContent = "⏹ Membatalkan...";
      });
      batchActionRow.append(cancelBatchBtn);
    }

    if (classUi.batchState.failedStudentIds && classUi.batchState.failedStudentIds.length > 0 && !classUi.batchState.isBatchGenerating) {
      const retryBtn = createElement("button", "btn-tool btn-tool-primary text-xs", `🔄 Coba Lagi yang Gagal (${classUi.batchState.failedStudentIds.length})`);
      retryBtn.type = "button";
      retryBtn.addEventListener("click", () => {
        const failedStudents = students.filter((s) => classUi.batchState.failedStudentIds.includes(s.id));
        runBatchReportGeneration(failedStudents, { isRetry: true, isResume: false });
      });
      batchActionRow.append(retryBtn);
    }

    if (classUi.batchState.unprocessedStudentIds && classUi.batchState.unprocessedStudentIds.length > 0 && !classUi.batchState.isBatchGenerating) {
      const resumeBtn = createElement("button", "btn-tool text-xs flex items-center gap-1", `▶ Lanjutkan Belum Diproses (${classUi.batchState.unprocessedStudentIds.length})`);
      resumeBtn.type = "button";
      resumeBtn.addEventListener("click", () => {
        const unprocessedStudents = students.filter((s) => classUi.batchState.unprocessedStudentIds.includes(s.id));
        runBatchReportGeneration(unprocessedStudents, { isRetry: false, isResume: true });
      });
      batchActionRow.append(resumeBtn);
    }

    const activeAcademicYearId = state.activeAcademicYearId || null;
    const activeSemesterId = state.activeSemesterId || null;

    const readyStudentsWithReports = students
      .map((student) => {
        const pendingKey = getPendingKey(student.id, classRoom.id, activeAcademicYearId, activeSemesterId);
        const pending = pendingReports.get(pendingKey);
        
        let reportToUse = null;
        if (pending && pending.draft && pending.reportContext) {
          reportToUse = {
            draft: pending.draft,
            reportContext: pending.reportContext
          };
        } else {
          const savedReport = (state.studentReports || []).find(
            (r) =>
              r &&
              r.studentId === student.id &&
              r.classId === classRoom.id &&
              (r.academicYearId || null) === activeAcademicYearId &&
              (r.semesterId || null) === activeSemesterId &&
              r.draft &&
              typeof r.draft === "object" &&
              r.reportContext &&
              typeof r.reportContext === "object"
          );
          if (savedReport) {
            reportToUse = savedReport;
          }
        }
        
        if (!reportToUse) return null;
        return { student, savedReport: reportToUse };
      })
      .filter(Boolean);

    const downloadAllBtn = createElement(
      "button",
      "btn-tool btn-tool-primary text-xs flex items-center gap-1.5 font-bold",
      `📥 Unduh Semua Laporan (${readyStudentsWithReports.length}/${students.length})`
    );
    downloadAllBtn.type = "button";
    downloadAllBtn.disabled = classUi.batchState.isBatchGenerating || readyStudentsWithReports.length === 0;
    if (downloadAllBtn.disabled) {
      downloadAllBtn.classList.add("opacity-50", "cursor-not-allowed");
    }

    downloadAllBtn.addEventListener("click", async () => {
      if (!window.html2pdf) {
        showReportPdfFailure(readyStudentsWithReports.map(({ student }) => student?.name || "Siswa").join(", "), "Persiapan mesin PDF", new Error("Mesin PDF belum tersedia. Muat ulang aplikasi lalu coba lagi."));
        return;
      }
      if (readyStudentsWithReports.length === 0) {
        window.alert("Belum ada laporan yang disimpan untuk kelas ini.");
        return;
      }

      const cleanClassName = (classRoom.name || "Kelas").replace(/[^a-zA-Z0-9]/g, "_");
      const pdfFilename = `Laporan_PJOK_${cleanClassName}.pdf`;

      downloadAllBtn.disabled = true;
      downloadAllBtn.textContent = `⏳ Menyiapkan PDF (${readyStudentsWithReports.length} siswa)...`;

      const stagingContainer = document.createElement("div");
      stagingContainer.className = "batch-pdf-export-staging";
      stagingContainer.style.position = "fixed";
      stagingContainer.style.top = "0";
      stagingContainer.style.left = "0";
      stagingContainer.style.width = "210mm";
      stagingContainer.style.background = "#ffffff";
      stagingContainer.style.pointerEvents = "none";
      stagingContainer.style.overflow = "visible";
      document.body.appendChild(stagingContainer);

      let exportStudentName = readyStudentsWithReports[0]?.student?.name || "Siswa";
      let exportStage = "Persiapan PDF";
      try {
        const opt = {
          margin: 0,
          filename: pdfFilename,
          image: {
            type: "jpeg",
            quality: 0.98
          },
          html2canvas: {
            scale: 2,
            useCORS: true,
            logging: false,
            backgroundColor: "#ffffff"
          },
          jsPDF: {
            unit: "mm",
            format: "a4",
            orientation: "portrait"
          },
          pagebreak: {
            mode: ["avoid-all", "css", "legacy"]
          }
        };

        let pdfDoc = null;
        let renderedPageCount = 0;

        for (let i = 0; i < readyStudentsWithReports.length; i++) {
          const { student, savedReport } = readyStudentsWithReports[i];
          exportStudentName = student?.name || "Siswa";
          exportStage = "Menyusun halaman laporan";
          if (
            !savedReport ||
            !savedReport.draft ||
            typeof savedReport.draft !== "object" ||
            !savedReport.reportContext ||
            typeof savedReport.reportContext !== "object"
          ) {
            throw new Error("Data laporan tidak valid untuk diekspor.");
          }

          downloadAllBtn.textContent = `⏳ Mengekspor PDF (${renderedPageCount + 1}/${readyStudentsWithReports.length})...`;

          const pageEl = createFinalReportPage({
            student,
            classRoom,
            draft: savedReport.draft,
            reportContext: savedReport.reportContext,
            school: (state.schools || [])[0] || null
          });

          // 1. Append page to staging DOM
          stagingContainer.replaceChildren(pageEl);

          pdfDoc = await appendReportToPdf({
            page: pageEl, options: opt, pdf: pdfDoc, studentName: exportStudentName
          });

          // Release page between iterations
          pageEl.remove();
          stagingContainer.replaceChildren();

          renderedPageCount++;
        }

        if (renderedPageCount === 0 || !pdfDoc) {
          window.alert("Tidak ada laporan valid yang dapat diekspor.");
          return;
        }

        // Final save
        exportStage = "Menyimpan PDF gabungan";
        exportStudentName = readyStudentsWithReports.map(({ student }) => student?.name || "Siswa").join(", ");
        await pdfDoc.save(pdfFilename, { returnPromise: true });
        showToast(`Berhasil mengunduh semua laporan kelas (${renderedPageCount} siswa)`);
      } catch (pdfErr) {
        console.error("[BATCH PDF GENERATION ERROR]", pdfErr);
        showReportPdfFailure(exportStudentName, exportStage, pdfErr);
      } finally {
        if (stagingContainer && stagingContainer.parentNode) {
          stagingContainer.parentNode.removeChild(stagingContainer);
        }
        downloadAllBtn.disabled = false;
        downloadAllBtn.textContent = `📥 Unduh Semua Laporan (${readyStudentsWithReports.length}/${students.length})`;
      }
    });

    batchActionRow.append(downloadAllBtn);

    const downloadExcelBtn = createElement(
      "button",
      "btn-tool btn-tool-primary text-xs flex items-center gap-1.5 font-bold",
      "📊 Unduh Excel Nilai"
    );
    downloadExcelBtn.type = "button";
    downloadExcelBtn.disabled = classUi.batchState.isBatchGenerating || readyStudentsWithReports.length === 0;
    if (downloadExcelBtn.disabled) {
      downloadExcelBtn.classList.add("opacity-50", "cursor-not-allowed");
    }

    downloadExcelBtn.addEventListener("click", () => {
      if (readyStudentsWithReports.length === 0) {
        showToast("Belum ada data laporan yang dapat diekspor.");
        return;
      }

      try {
        exportReportScoresToExcel({
          classRoom,
          studentReports: readyStudentsWithReports
        });
        showToast("Berhasil mengunduh Excel nilai");
      } catch (err) {
        console.error("[EXCEL EXPORT ERROR]", err);
        showToast("Gagal mengunduh Excel nilai: " + (err?.message || ""));
      }
    });

    batchActionRow.append(downloadExcelBtn);

    batchPanel.append(batchActionRow);

    // Batch Status / Progress Indicator Box
    clearClassCooldownTimer(classRoom.id);
    const hasDiagError = Boolean(
      classUi.batchState.diagnostic?.lastFailure ||
      classUi.batchState.diagnostic?.errorCode ||
      classUi.batchState.diagnostic?.errorMessage ||
      (classUi.batchState.failedCount && classUi.batchState.failedCount > 0)
    );
    const showProgressBox = Boolean(classUi.batchState.isBatchGenerating || classUi.batchState.statusSummary || hasDiagError);

    if (showProgressBox) {
      const isGenerating = Boolean(classUi.batchState.isBatchGenerating);
      const isHalted = Boolean(classUi.batchState.statusSummary && /(dijeda|dihentikan|dibatalkan)/i.test(classUi.batchState.statusSummary));
      const progressBox = createElement("div", "p-3 rounded-lg border text-xs space-y-2 mt-2 " +
        (isGenerating
          ? "bg-blue-50 border-blue-200 text-blue-900 dark:bg-blue-950/40 dark:border-blue-800 dark:text-blue-200"
          : (isHalted || (hasDiagError && classUi.batchState.failedCount > 0)
              ? "bg-amber-50 border-amber-200 text-amber-900 dark:bg-amber-950/40 dark:border-amber-800 dark:text-amber-200"
              : "bg-slate-50 border-slate-200 text-slate-800 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-200"))
      );

      if (isGenerating) {
        const diag = classUi.batchState.diagnostic;
        const progressP = createElement("p", "font-bold", `Siswa ${classUi.batchState.currentStudentIndex || 0} dari ${classUi.batchState.totalStudents || 0}`);
        const currentStudentP = createElement("p", "text-subtle", `Sedang diproses: ${classUi.batchState.currentStudentName || "-"}`);

        const stageLabel = diag?.stage === BATCH_STAGES.API_RETRY_WAITING
          ? (diag.retryReasonText || "Layanan AI sedang tidak tersedia.")
          : getDiagnosticStageLabel(diag?.stage);
        const stageP = stageLabel ? createElement("p", "font-medium text-xs text-primary flex items-center gap-1", `⏳ ${stageLabel}`) : null;

        const progressBarWrap = createElement("div", "w-full bg-slate-200 dark:bg-slate-700 h-2 rounded-full overflow-hidden mt-1");
        const pct = classUi.batchState.totalStudents > 0
          ? Math.round(((classUi.batchState.successCount + classUi.batchState.failedCount + classUi.batchState.skippedCount) / classUi.batchState.totalStudents) * 100)
          : 0;
        const progressBarFill = createElement("div", "bg-primary h-full transition-all duration-300");
        progressBarFill.style.width = `${pct}%`;
        progressBarWrap.append(progressBarFill);

        const activeModelLabel = diag?.actualModel || diag?.apiModel || classUi.batchState.frozenModelId;
        const activeModeLabel = diag?.modelSelectionMode === "manual"
          ? "Manual"
          : (diag?.modelSelectionMode === "auto" ? "Otomatis" : "");
        const compatLabel = diag?.compatibilityLevel === "verified"
          ? "Terverifikasi"
          : (diag?.compatibilityLevel === "estimated" ? "Diperkirakan" : "");
        const modelInfoP = activeModelLabel
          ? createElement("p", "text-subtle text-xs", `Model aktif: ${activeModelLabel}${activeModeLabel ? ` (${activeModeLabel}${compatLabel ? ` • ${compatLabel}` : ""})` : ""}`)
          : null;

        progressBox.append(progressP, currentStudentP);
        if (modelInfoP) progressBox.append(modelInfoP);
        if (stageP) progressBox.append(stageP);
        progressBox.append(progressBarWrap);

        const timerEl = createElement("p", "text-xs font-medium mt-2");
        timerEl.id = "batch-student-timer";

        if (diag?.stage === BATCH_STAGES.MODEL_DISCOVERY) {
          timerEl.textContent = "Memeriksa daftar dan kompatibilitas model Gemini...";
          timerEl.className = "text-xs font-medium mt-2 text-blue-700 dark:text-blue-300";
        } else if (diag?.stage === BATCH_STAGES.RATE_LIMIT_COOLDOWN_WAITING && diag.cooldownUntilMs) {
          const remainingSec = Math.max(0, Math.ceil((diag.cooldownUntilMs - Date.now()) / 1000));
          timerEl.textContent = `Menunggu masa jeda batas permintaan AI (Retry-After) dalam ${remainingSec} detik.`;
          timerEl.className = "text-xs font-medium mt-2 text-amber-700 dark:text-amber-300";
        } else if (diag?.stage === BATCH_STAGES.QUEUE_PACING_WAITING && diag.pacingStartedAt) {
          const targetEndMs = new Date(diag.pacingStartedAt).getTime() + (diag.pacingWaitMs || 0);
          const remainingSec = Math.max(0, Math.ceil((targetEndMs - Date.now()) / 1000));
          timerEl.textContent = `Menunggu antrean AI dalam ${remainingSec} detik.`;
          timerEl.className = "text-xs font-medium mt-2 text-blue-700 dark:text-blue-300";
        } else if (diag?.stage === BATCH_STAGES.QUEUE_WAITING) {
          const posText = diag.queuePosition && diag.queueLength
            ? ` (posisi ${diag.queuePosition} dari ${diag.queueLength})`
            : "";
          timerEl.textContent = `Menunggu giliran antrean AI${posText}...`;
          timerEl.className = "text-xs font-medium mt-2 text-blue-700 dark:text-blue-300";
        } else if (diag?.stage === BATCH_STAGES.API_RETRY_WAITING && diag.retryStartedAt) {
          const targetEndMs = new Date(diag.retryStartedAt).getTime() + (diag.retryWaitMs || 0);
          const remainingSec = Math.max(0, Math.ceil((targetEndMs - Date.now()) / 1000));
          const retryAttempt = diag.retryAttempt || 1;
          const maxRetries = diag.maxRetries || 3;
          timerEl.textContent = `Percobaan ulang ${retryAttempt} dari ${maxRetries} dalam ${remainingSec} detik.`;
          timerEl.className = "text-xs font-medium mt-2 text-amber-700 dark:text-amber-300";
        } else if (diag?.stage === BATCH_STAGES.API_WAITING && diag.requestStartedAt) {
          const elapsed = Math.max(
            0,
            Math.floor((Date.now() - new Date(diag.requestStartedAt).getTime()) / 1000)
          );

          const status = elapsed < 20
            ? "Menunggu respons AI"
            : elapsed < 40
              ? "Respons mulai lambat"
              : "Mendekati batas waktu";

          const color = elapsed < 20
            ? "text-slate-500 dark:text-slate-400"
            : elapsed < 40
              ? "text-yellow-600 dark:text-yellow-400"
              : "text-orange-600 dark:text-orange-400";

          timerEl.textContent = `${status} • ${elapsed} detik`;
          timerEl.className = `text-xs font-medium mt-2 ${color}`;
        }

        progressBox.append(timerEl);
      } else if (classUi.batchState.statusSummary || hasDiagError) {
        if (classUi.batchState.statusSummary) {
          const isHaltedSummary = /(dijeda|dihentikan|dibatalkan)/i.test(classUi.batchState.statusSummary);
          const summaryP = createElement("p", isHaltedSummary ? "font-bold text-amber-900 dark:text-amber-200" : "font-semibold", classUi.batchState.statusSummary);
          progressBox.append(summaryP);
          if (classUi.batchState.unprocessedCount > 0 && !isHaltedSummary) {
            const detailP = createElement("p", "text-subtle text-xs mt-1",
              `Siswa berhasil: ${classUi.batchState.successCount} • Gagal: ${classUi.batchState.failedCount} • Dilewati: ${classUi.batchState.skippedCount} • Belum diproses: ${classUi.batchState.unprocessedCount}`
            );
            progressBox.append(detailP);
          }
        }
        const diagFailure = classUi.batchState.diagnostic?.lastFailure || classUi.batchState.diagnostic;
        if (hasDiagError && diagFailure && (diagFailure.googleMessage || diagFailure.googleReason || (diagFailure.googleFields && diagFailure.googleFields.length) || diagFailure.isQuotaExhausted || diagFailure.retryAfterSeconds != null || diagFailure.rateLimitCategory || diagFailure.errorCode === "NO_COMPATIBLE_MODEL")) {
          const googleInfo = getFriendlyErrorMessage(
            diagFailure.errorCode,
            diagFailure.errorMessage,
            diagFailure.httpStatus,
            diagFailure.googleStatus,
            diagFailure.googleMessage,
            {
              retryAfterSeconds: diagFailure.retryAfterSeconds ?? null,
              isQuotaExhausted: Boolean(diagFailure.isQuotaExhausted),
              rateLimitCategory: diagFailure.rateLimitCategory || null
            }
          );
          progressBox.append(createElement("p", "text-xs text-amber-900 dark:text-amber-200 mt-1", googleInfo));
        }

        const currentKey = getGeminiApiKey();
        const keyCooldown = currentKey ? getApiKeyCooldown(currentKey) : { active: false };
        if (keyCooldown.active && keyCooldown.remainingSeconds > 0) {
          const cooldownCountdownP = createElement(
            "p",
            "text-xs font-semibold text-amber-800 dark:text-amber-200 mt-1",
            `⏳ Masa jeda Retry-After aktif: tunggu ${keyCooldown.remainingSeconds} detik lagi sebelum melanjutkan.`
          );
          progressBox.append(cooldownCountdownP);
          const intervalId = setInterval(() => {
            const latest = getApiKeyCooldown(currentKey);
            if (!latest.active || latest.remainingSeconds <= 0) {
              clearClassCooldownTimer(classRoom.id);
              cooldownCountdownP.textContent = "✓ Masa jeda Retry-After selesai. Anda dapat melanjutkan batch.";
              cooldownCountdownP.className = "text-xs font-semibold text-emerald-700 dark:text-emerald-300 mt-1";
            } else {
              cooldownCountdownP.textContent = `⏳ Masa jeda Retry-After aktif: tunggu ${latest.remainingSeconds} detik lagi sebelum melanjutkan.`;
            }
          }, 1000);
          activeCooldownTimers.set(classRoom.id, intervalId);
        }

        const recovery = classUi.batchState.modelRecovery;
        if (recovery && recovery.canOfferModelSwitch && !recovery.isQuotaExhausted && !recovery.isRateLimited) {
          const remainingStudents = students.filter((s) => {
            const st = classUi.batchState.studentStatuses?.[s.id];
            return st !== "Berhasil" && !(typeof st === "string" && st.startsWith("Dilewati"));
          });

          if (remainingStudents.length > 0) {
            const recoveryBox = createElement("div", "mt-2 p-2.5 rounded border border-amber-300 dark:border-amber-700 bg-white/70 dark:bg-slate-900/50 space-y-2");
            recoveryBox.append(
              createElement("p", "font-semibold text-xs text-amber-900 dark:text-amber-200", recovery.reasonText || "Pilih model alternatif untuk melanjutkan sisa siswa.")
            );

            const candidates = Array.isArray(recovery.candidates) ? recovery.candidates : [];
            if (candidates.length > 0) {
              const controlsRow = createElement("div", "flex flex-wrap items-center gap-2");
              const altSelect = document.createElement("select");
              altSelect.className = "input-text text-xs";
              const chosenAltId = recovery.selectedModelId || candidates[0].id;
              recovery.selectedModelId = chosenAltId;

              candidates.forEach((cand) => {
                const opt = document.createElement("option");
                opt.value = cand.id;
                const candCompat = cand.compatibilityLevel === "verified" ? "Terverifikasi" : "Diperkirakan";
                opt.textContent = `${cand.displayName || cand.id} (${cand.id} • ${candCompat})`;
                opt.selected = cand.id === chosenAltId;
                altSelect.append(opt);
              });
              altSelect.addEventListener("change", (e) => {
                recovery.selectedModelId = e.target.value;
              });

              const applyAltBtn = createElement(
                "button",
                "btn-tool btn-tool-primary text-xs font-semibold",
                `✨ Gunakan Model Alternatif & Lanjutkan (${remainingStudents.length})`
              );
              applyAltBtn.type = "button";
              applyAltBtn.addEventListener("click", async () => {
                const chosenId = recovery.selectedModelId || candidates[0].id;
                const key = getGeminiApiKey();
                if (!key) {
                  showToast("API key belum diatur.");
                  return;
                }
                applyAltBtn.disabled = true;
                applyAltBtn.textContent = "Memvalidasi model alternatif...";
                try {
                  const validation = await validateAlternativeModelCandidate({
                    apiKey: key,
                    modelId: chosenId,
                    forceRefresh: false,
                    excludeModelIds: recovery.triedModels || [],
                    autoDiscover: actions?.aiDiscoveryOptions?.autoDiscover !== false,
                    timeoutMs: actions?.aiDiscoveryOptions?.timeoutMs || DEFAULT_DISCOVERY_TIMEOUT_MS
                  });
                  if (!validation.valid) {
                    recovery.candidates = validation.candidates || [];
                    recovery.selectedModelId = recovery.candidates[0]?.id || "";
                    recovery.discoveryMessage = validation.reason || `Model ${chosenId} tidak tersedia atau tidak kompatibel.`;
                    showToast(recovery.discoveryMessage);
                    render();
                    return;
                  }
                  await runBatchReportGeneration(remainingStudents, {
                    isModelRecoveryContinue: true,
                    overrideModelId: chosenId,
                    modelSwitchReason: `Pengguna menyetujui peralihan ke model alternatif ${chosenId} setelah kendala pada ${recovery.failedModelId || "model sebelumnya"}`
                  });
                } catch (valErr) {
                  recovery.discoveryMessage = valErr?.message || "Gagal memvalidasi model alternatif.";
                  showToast(recovery.discoveryMessage);
                  render();
                }
              });
              controlsRow.append(altSelect, applyAltBtn);
              recoveryBox.append(controlsRow);
              if (recovery.discoveryMessage) {
                recoveryBox.append(createElement("p", "text-xs text-amber-800 dark:text-amber-300", recovery.discoveryMessage));
              }
            } else {
              const discoverRow = createElement("div", "flex flex-wrap items-center gap-2");
              const discoverBtn = createElement(
                "button",
                "btn-tool text-xs font-semibold",
                recovery.isDiscovering ? "Mencari Model Alternatif..." : "🔍 Cari Model Alternatif"
              );
              discoverBtn.type = "button";
              discoverBtn.disabled = Boolean(recovery.isDiscovering);
              discoverBtn.addEventListener("click", async () => {
                const key = getGeminiApiKey();
                if (!key) {
                  showToast("API key belum diatur.");
                  return;
                }
                recovery.isDiscovering = true;
                recovery.discoveryMessage = "";
                render();
                try {
                  const catalog = await discoverGeminiModels({
                    apiKey: key,
                    forceRefresh: true,
                    timeoutMs: actions?.aiDiscoveryOptions?.timeoutMs || DEFAULT_DISCOVERY_TIMEOUT_MS
                  });
                  const found = getAlternativeModelCandidates({
                    apiKey: key,
                    excludeModelIds: recovery.triedModels || [],
                    catalog
                  });
                  recovery.candidates = found;
                  recovery.selectedModelId = found[0]?.id || "";
                  if (found.length === 0) {
                    recovery.discoveryMessage = "Tidak ada model alternatif kompatibel yang tersisa untuk API key ini.";
                  }
                } catch (discErr) {
                  recovery.discoveryMessage = discErr?.message || "Gagal memuat daftar model alternatif.";
                } finally {
                  recovery.isDiscovering = false;
                  render();
                }
              });
              discoverRow.append(discoverBtn);
              if (recovery.discoveryMessage) {
                discoverRow.append(createElement("span", "text-xs text-subtle", recovery.discoveryMessage));
              }
              recoveryBox.append(discoverRow);
            }
            progressBox.append(recoveryBox);
          }
        }
      }

      // Copy Diagnostic Button: Tampil saat batch berjalan atau batch gagal/ada diagnostic error
      if (isGenerating || hasDiagError) {
        const copyDiagRow = createElement("div", "pt-1 flex items-center justify-between gap-2");
        const copyDiagBtn = createElement("button", "btn-tool text-xs text-subtle hover:text-foreground flex items-center gap-1", "📋 Salin Diagnostik AI");
        copyDiagBtn.type = "button";
        copyDiagBtn.addEventListener("click", () => {
          void copyAiDiagnosticWithFeedback(classUi.batchState.diagnostic, copyDiagBtn);
        });
        copyDiagRow.append(copyDiagBtn);
        progressBox.append(copyDiagRow);
      }

      batchPanel.append(progressBox);
    }

    container.append(batchPanel);

    async function runBatchReportGeneration(targetStudents, options = {}, maybeResume = false) {
      let isRetry = false;
      let isResume = false;
      let isModelRecoveryContinue = false;
      let overrideModelId = null;
      let modelSwitchReasonArg = null;
      if (typeof options === "boolean") {
        isRetry = options;
        isResume = Boolean(maybeResume);
      } else if (options && typeof options === "object") {
        isRetry = Boolean(options.isRetry);
        isResume = Boolean(options.isResume);
        isModelRecoveryContinue = Boolean(options.isModelRecoveryContinue);
        overrideModelId = options.overrideModelId || null;
        modelSwitchReasonArg = options.modelSwitchReason || null;
      }
      const isContinuing = isRetry || isResume || isModelRecoveryContinue;

      const apiKey = getGeminiApiKey();

      if (!apiKey) {
        void showInfoModal({
          title: "AI Belum Dikonfigurasi",
          message: "AI belum dikonfigurasi. Atur Gemini API Key di Pengaturan → AI.",
          buttonText: "Mengerti",
          tone: "warning"
        });
        return;
      }

      if (classUi.batchState.isBatchGenerating) return;

      if (isContinuing && Array.isArray(targetStudents)) {
        const statusesSnapshot = classUi.batchState.studentStatuses || {};
        targetStudents = targetStudents.filter((s) => {
          if (!s) return false;
          const st = statusesSnapshot[s.id];
          if (st === "Berhasil") return false;
          if (isModelRecoveryContinue) return !(typeof st === "string" && st.startsWith("Dilewati"));
          if (isRetry) return typeof st === "string" && st.startsWith("Gagal");
          return !st || st === "Belum diproses";
        });
      }

      if (!targetStudents || targetStudents.length === 0) {
        return;
      }

      // 1. Normalize assessment selection to current classRoom.id
      const validClassSessionIds = new Set(
        (state.assessmentSessions || [])
          .filter((as) => as && as.classId === classRoom.id)
          .map((as) => as.id)
      );

      if (!classUi.batchReportSelection) {
        classUi.batchReportSelection = {
          assessmentSessionIds: [],
          includeGrowth: false,
          includeObservations: false
        };
      } else if (Array.isArray(classUi.batchReportSelection.assessmentSessionIds)) {
        classUi.batchReportSelection.assessmentSessionIds = classUi.batchReportSelection.assessmentSessionIds.filter(
          (id) => validClassSessionIds.has(id)
        );
      } else {
        classUi.batchReportSelection.assessmentSessionIds = [];
      }

      let sourceSelection;
      let frozenScoringConfig;

      if (isContinuing) {
        const activeAcademicYearId = state.activeAcademicYearId || null;
        const activeSemesterId = state.activeSemesterId || null;

        const isSnapshotMissing =
          !classUi.batchState.classId ||
          !classUi.batchState.frozenSourceSelection ||
          !classUi.batchState.frozenScoringConfig ||
          !classUi.batchState.frozenReportDetails;

        const isClassMismatch = classUi.batchState.classId !== classRoom.id;
        const isPeriodMismatch =
          (classUi.batchState.academicYearId || null) !== activeAcademicYearId ||
          (classUi.batchState.semesterId || null) !== activeSemesterId;

        if (isSnapshotMissing || isClassMismatch || isPeriodMismatch) {
          const actionLabel = isResume ? "melanjutkan batch" : "mencoba lagi siswa yang gagal";
          void showInfoModal({
            title: "Batch Tidak Dapat Dilanjutkan",
            message: `Snapshot konfigurasi batch awal tidak tersedia atau kelas/periode telah berubah. Tidak dapat ${actionLabel}.`,
            buttonText: "Mengerti",
            tone: "warning"
          });
          return;
        }

        sourceSelection = classUi.batchState.frozenSourceSelection;
        frozenScoringConfig = classUi.batchState.frozenScoringConfig;

        if (!classUi.batchState.frozenModelId) {
          const fallbackResolved = resolveGeminiModel({ apiKey, feature: "report" });
          classUi.batchState.frozenModelId = fallbackResolved.modelId || DEFAULT_GEMINI_MODEL;
          classUi.batchState.frozenModelMode = fallbackResolved.mode || "auto";
        }
        if (isModelRecoveryContinue && overrideModelId) {
          classUi.batchState.frozenModelId = overrideModelId;
          classUi.batchState.triedModels = Array.from(
            new Set([...(classUi.batchState.triedModels || []), overrideModelId])
          );
          classUi.batchState.modelSwitchReason = modelSwitchReasonArg || `Peralihan model ke ${overrideModelId}`;
        }
        classUi.batchState.modelRecovery = null;
      } else {
        frozenScoringConfig = { enabled: false };
        if (classUi.batchScoringConfig && classUi.batchScoringConfig.enabled) {
          const minStr = String(classUi.batchScoringConfig.minScore ?? "").trim();
          const maxStr = String(classUi.batchScoringConfig.maxScore ?? "").trim();
          if (!minStr || !maxStr) {
            void showInfoModal({
              title: "Rentang Konversi Diperlukan",
              message: "Rentang konversi tidak boleh kosong. Masukkan nilai minimum dan maksimum.",
              buttonText: "Mengerti",
              tone: "warning"
            });
            return;
          }
          const minNum = Number(minStr);
          const maxNum = Number(maxStr);
          if (!Number.isFinite(minNum) || !Number.isFinite(maxNum) || minNum < 0 || maxNum > 100 || minNum >= maxNum) {
            void showInfoModal({
              title: "Rentang Konversi Tidak Valid",
              message: "Rentang konversi tidak valid (0 ≤ minimum < maksimum ≤ 100).",
              buttonText: "Mengerti",
              tone: "warning"
            });
            return;
          }
          frozenScoringConfig = { enabled: true, minScore: minNum, maxScore: maxNum };
        }

        sourceSelection = snapshotBatchReportSelection(classUi.batchReportSelection, validClassSessionIds);

        classUi.batchState.classId = classRoom.id;
        classUi.batchState.className = classRoom.name;
        classUi.batchState.academicYearId = state.activeAcademicYearId || null;
        classUi.batchState.semesterId = state.activeSemesterId || null;
        classUi.batchState.frozenSourceSelection = sourceSelection;
        classUi.batchState.frozenScoringConfig = frozenScoringConfig;
        classUi.batchState.frozenReportDetails = { ...classUi.batchReportDetails };
        classUi.batchState.batchStudentIds = students.map((s) => s.id);
        classUi.batchState.frozenModelId = null;
        classUi.batchState.frozenModelMode = "auto";
        classUi.batchState.frozenCompatibilityLevel = "estimated";
        classUi.batchState.modelSwitchReason = null;
        classUi.batchState.triedModels = [];
        classUi.batchState.failedModels = [];
        classUi.batchState.modelRecovery = null;
      }

      const effectiveSessionIdSet = new Set(sourceSelection.assessmentSessionIds || []);
      const targetStudentIdSet = new Set(targetStudents.map((s) => s.id));

      const hasAssessmentData = (state.assessmentResults || []).some(
        (r) => targetStudentIdSet.has(r.studentId) && effectiveSessionIdSet.has(r.assessmentSessionId)
      );

      const hasGrowthData = sourceSelection.includeGrowth &&
        (state.growthRecords || []).some((g) => targetStudentIdSet.has(g.studentId));

      const hasObservationData = sourceSelection.includeObservations &&
        (state.studentObservations || []).some((o) => targetStudentIdSet.has(o.studentId));

      const hasAnyDataSource = hasAssessmentData || hasGrowthData || hasObservationData;

      if (!hasAnyDataSource) {
        void showInfoModal({
          title: "Sumber Data Kosong",
          message: "Tidak ada data yang dapat digunakan untuk membuat laporan. Periksa pilihan asesmen atau sumber data.",
          buttonText: "Mengerti",
          tone: "warning"
        });
        return;
      }

      function syncBatchStateCounts() {
        const allIds = classUi.batchState.batchStudentIds || students.map((s) => s.id);
        const statuses = classUi.batchState.studentStatuses || {};

        let success = 0;
        let failed = 0;
        let skipped = 0;
        let unprocessed = 0;

        const failedIdsSet = new Set();
        const unprocessedIdsSet = new Set();

        for (const id of allIds) {
          const status = statuses[id];
          if (status === "Berhasil") {
            success++;
          } else if (typeof status === "string" && status.startsWith("Dilewati")) {
            skipped++;
          } else if (typeof status === "string" && status.startsWith("Gagal")) {
            failed++;
            failedIdsSet.add(id);
          } else {
            unprocessed++;
            unprocessedIdsSet.add(id);
          }
        }

        classUi.batchState.totalStudents = allIds.length;
        classUi.batchState.successCount = success;
        classUi.batchState.failedCount = failed;
        classUi.batchState.skippedCount = skipped;
        classUi.batchState.unprocessedCount = unprocessed;
        classUi.batchState.failedStudentIds = Array.from(failedIdsSet);
        classUi.batchState.unprocessedStudentIds = Array.from(unprocessedIdsSet);
        if (classUi.batchState.diagnostic) {
          Object.assign(classUi.batchState.diagnostic, {
            successCount: success,
            failedCount: failed,
            skippedCount: skipped,
            unprocessedCount: unprocessed
          });
        }
      }

      if (!isContinuing) {
        classUi.batchState.studentStatuses = {};
        for (const s of students) {
          classUi.batchState.studentStatuses[s.id] = undefined;
        }
        syncBatchStateCounts();
      } else {
        if (!classUi.batchState.studentStatuses) {
          classUi.batchState.studentStatuses = {};
        }
        syncBatchStateCounts();
      }

      const runId = classUi.batchState.diagnostic?.runId && isContinuing
        ? classUi.batchState.diagnostic.runId
        : `batch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const startedAt = new Date().toISOString();
      const previousFailure = classUi.batchState.diagnostic?.lastFailure;
      const lastFailure = previousFailure && typeof previousFailure === "object"
        ? Object.fromEntries(
            Object.entries(previousFailure).filter(([key]) =>
              !["studentId", "studentName", "studentNumber", "student"].includes(key)
            )
          )
        : null;

      const batchIdsList = Array.isArray(classUi.batchState.batchStudentIds) && classUi.batchState.batchStudentIds.length
        ? classUi.batchState.batchStudentIds
        : targetStudents.map((s) => s.id);

      const batchScopeId = `batch:${classRoom.id}:${runId}`;
      const batchAbortController = new AbortController();
      batchAbortController._queueScopeId = batchScopeId;
      const prevController = activeBatchControllers.get(classRoom.id);
      if (prevController) {
        prevController.abort();
        if (prevController._queueScopeId) {
          sharedAiRequestQueue.cancelScope(prevController._queueScopeId);
        }
      }
      activeBatchControllers.set(classRoom.id, batchAbortController);

      let activeModelId = classUi.batchState.frozenModelId || DEFAULT_GEMINI_MODEL;
      let activeModelMode = classUi.batchState.frozenModelMode || "auto";
      let activeCompatLevel = classUi.batchState.frozenCompatibilityLevel || "estimated";
      let activeEp = buildGeminiEndpoint(activeModelId);
      let activeSwitchReason = classUi.batchState.modelSwitchReason || null;
      const failedModelIds = new Set(
        isContinuing && Array.isArray(classUi.batchState.failedModels)
          ? classUi.batchState.failedModels
          : []
      );
      const estimatedTokenNeeds = estimateRequiredTokens({ feature: "report" });
      let batchDiscoveryStatus = "SKIPPED";

      classUi.batchState.isBatchGenerating = true;
      classUi.batchState.currentStudentIndex = 0;
      classUi.batchState.currentStudentName = "";
      classUi.batchState.statusSummary = null;
      classUi.batchState.consecutiveHttp400Count = 0;
      classUi.batchState.diagnostic = {
        feature: "Laporan Batch AI",
        runId,
        startedAt,
        stage: BATCH_STAGES.BATCH_STARTED,
        studentIndex: 0,
        totalStudents: batchIdsList.length,
        successCount: classUi.batchState.successCount,
        failedCount: classUi.batchState.failedCount,
        skippedCount: classUi.batchState.skippedCount,
        unprocessedCount: classUi.batchState.unprocessedCount,
        assessmentCount: 0,
        growthCount: 0,
        observationCount: 0,
        queueStatus: null,
        pacingMs: null,
        pacingWaitMs: null,
        pacingStartedAt: null,
        queuePosition: null,
        queueLength: null,
        requestStartedAt: null,
        responseReceivedAt: null,
        elapsedMs: null,
        attemptCount: null,
        retryCount: null,
        retryExhausted: false,
        attemptHistory: [],
        stopReason: null,
        retryAttempt: 0,
        maxRetries: 1,
        retryWaitMs: null,
        retryStartedAt: null,
        retryHttpStatus: null,
        retryReasonText: null,
        retryAfterSeconds: null,
        isQuotaExhausted: false,
        rateLimitCategory: null,
        cooldownUntilMs: null,
        cooldownWaitMs: null,
        compatibilityLevel: activeCompatLevel,
        discoveryStatus: batchDiscoveryStatus,
        isModelCompatibilityError: false,
        httpStatus: null,
        googleStatus: null,
        googleMessage: null,
        googleReason: null,
        googleFields: [],
        requestedModel: activeEp.apiModel,
        actualModel: activeEp.apiModel,
        modelSelectionMode: activeModelMode,
        modelSwitchReason: activeSwitchReason,
        batchRecoveryStatus: isModelRecoveryContinue ? "MODEL_SWITCH_RESUMED" : null,
        apiModel: activeEp.apiModel,
        apiEndpoint: activeEp.apiEndpoint,
        initialModel: activeEp.apiModel,
        attemptedModels: [],
        cooldownModels: [],
        studentElapsedMs: null,
        pauseReason: null,
        resumeState: isContinuing ? "RESUMING" : "NEW_BATCH",
        requestBytes: null,
        requestChars: null,
        failureStage: null,
        consecutiveHttp400Count: 0,
        lastCompletedStage: null,
        errorCode: null,
        errorMessage: null,
        lastFailure
      };

      let batchTimerInterval = null;
      let consecutiveHttp400Count = 0;
      let consecutiveServerErrorCount = 0;
      let wasBatchHalted = false;
      let hasModelCompatFailureInRun = false;

      function updateAiWaitingIndicator() {
        const timerEl = document.getElementById("batch-student-timer");
        if (!timerEl) return;

        const diag = classUi.batchState.diagnostic;
        if (!diag) {
          timerEl.textContent = "";
          return;
        }

        if (diag.stage === BATCH_STAGES.MODEL_DISCOVERY) {
          timerEl.textContent = "Memeriksa daftar dan kompatibilitas model Gemini...";
          timerEl.className = "text-xs font-medium mt-2 text-blue-700 dark:text-blue-300";
          return;
        }

        if (diag.stage === BATCH_STAGES.RATE_LIMIT_COOLDOWN_WAITING && diag.cooldownUntilMs) {
          const remainingSec = Math.max(0, Math.ceil((diag.cooldownUntilMs - Date.now()) / 1000));
          timerEl.textContent = `Menunggu masa jeda batas permintaan AI (Retry-After) dalam ${remainingSec} detik.`;
          timerEl.className = "text-xs font-medium mt-2 text-amber-700 dark:text-amber-300";
          return;
        }

        if (diag.stage === BATCH_STAGES.QUEUE_PACING_WAITING && diag.pacingStartedAt) {
          const targetEndMs = new Date(diag.pacingStartedAt).getTime() + (diag.pacingWaitMs || 0);
          const remainingSec = Math.max(0, Math.ceil((targetEndMs - Date.now()) / 1000));
          timerEl.textContent = `Menunggu antrean AI dalam ${remainingSec} detik.`;
          timerEl.className = "text-xs font-medium mt-2 text-blue-700 dark:text-blue-300";
          return;
        }

        if (diag.stage === BATCH_STAGES.QUEUE_WAITING) {
          const posText = diag.queuePosition && diag.queueLength
            ? ` (posisi ${diag.queuePosition} dari ${diag.queueLength})`
            : "";
          timerEl.textContent = `Menunggu giliran antrean AI${posText}...`;
          timerEl.className = "text-xs font-medium mt-2 text-blue-700 dark:text-blue-300";
          return;
        }

        if (diag.stage === BATCH_STAGES.API_RETRY_WAITING && diag.retryStartedAt) {
          const targetEndMs = new Date(diag.retryStartedAt).getTime() + (diag.retryWaitMs || 0);
          const remainingSec = Math.max(0, Math.ceil((targetEndMs - Date.now()) / 1000));
          const retryAttempt = diag.retryAttempt || 1;
          const maxRetries = diag.maxRetries || 3;
          timerEl.textContent = `Percobaan ulang ${retryAttempt} dari ${maxRetries} dalam ${remainingSec} detik.`;
          timerEl.className = "text-xs font-medium mt-2 text-amber-700 dark:text-amber-300";
          return;
        }

        if (diag.stage !== BATCH_STAGES.API_WAITING || !diag.requestStartedAt) {
          timerEl.textContent = "";
          return;
        }

        const elapsed = Math.max(
          0,
          Math.floor((Date.now() - new Date(diag.requestStartedAt).getTime()) / 1000)
        );
        
        let statusText = "";
        let statusClass = "text-slate-500 dark:text-slate-400";

        if (elapsed < 20) {
          statusText = `Menunggu respons AI • ${elapsed} detik`;
        } else if (elapsed < 40) {
          statusText = `Respons mulai lambat • ${elapsed} detik`;
          statusClass = "text-yellow-600 dark:text-yellow-400";
        } else {
          statusText = `Mendekati batas waktu • ${elapsed} detik`;
          statusClass = "text-orange-600 dark:text-orange-400";
        }

        timerEl.textContent = statusText;
        timerEl.className = `text-xs font-medium mt-2 ${statusClass}`;
      }

      function clearBatchTimer() {
        if (batchTimerInterval) {
          clearInterval(batchTimerInterval);
          batchTimerInterval = null;
        }
      }

      function updateDiag(newStage, updates = {}) {
        if (!classUi.batchState.diagnostic) return;
        const diag = classUi.batchState.diagnostic;
        if (diag.stage !== newStage) {
          diag.lastCompletedStage = diag.stage;
          diag.stage = newStage;
        }
        Object.assign(diag, updates);
        
        // Reset timer if starting API waiting, retry wait, pacing, or cooldown countdown
        if (
          newStage === BATCH_STAGES.API_WAITING ||
          newStage === BATCH_STAGES.API_RETRY_WAITING ||
          newStage === BATCH_STAGES.QUEUE_PACING_WAITING ||
          newStage === BATCH_STAGES.RATE_LIMIT_COOLDOWN_WAITING
        ) {
          clearBatchTimer();
          updateAiWaitingIndicator();
          batchTimerInterval = setInterval(() => {
            updateAiWaitingIndicator();
          }, 1000);
        } else {
          clearBatchTimer();
          updateAiWaitingIndicator();
        }
      }

      try {
        render();
        if (actions?.requestAppRender) {
          actions.requestAppRender();
        }

        if (!isContinuing) {
          let batchCatalog = null;
          if (actions?.aiDiscoveryOptions?.autoDiscover !== false && hasPersistentCatalogStorage()) {
            updateDiag(BATCH_STAGES.MODEL_DISCOVERY, { discoveryStatus: "CHECKING" });
            render();
            if (actions?.requestAppRender) {
              actions.requestAppRender();
            }
            try {
              batchCatalog = await ensureGeminiModelCatalog({
                apiKey,
                signal: batchAbortController.signal,
                timeoutMs: actions?.aiDiscoveryOptions?.timeoutMs || DEFAULT_DISCOVERY_TIMEOUT_MS,
                autoDiscover: true
              });
              batchDiscoveryStatus = batchCatalog?.fromCache ? "CACHED" : "DISCOVERED";
            } catch (discErr) {
              if (discErr?.isCancelled || batchAbortController.signal.aborted) {
                const cancelReason = "Batch dibatalkan oleh pengguna.";
                updateDiag(BATCH_STAGES.BATCH_HALTED, {
                  errorCode: "BATCH_CANCELLED",
                  errorMessage: cancelReason,
                  stopReason: "Batch dibatalkan saat memeriksa daftar model",
                  discoveryStatus: "CANCELLED"
                });
                classUi.batchState.statusSummary = `${cancelReason} (0 berhasil, 0 gagal, 0 dilewati, ${targetStudents.length} belum diproses)`;
                return;
              }
              batchDiscoveryStatus = discErr?.code === "AI_REQUEST_TIMEOUT" ? "TIMEOUT" : "FAILED";
              const discCode = discErr?.isApiKeyError ? "AUTH_ERROR" : (discErr?.code || "MODEL_DISCOVERY_FAILED");
              const discMsg = discErr?.message || "Gagal memeriksa daftar model AI.";
              updateDiag(BATCH_STAGES.ERROR, {
                errorCode: discCode,
                errorMessage: discMsg,
                httpStatus: discErr?.httpStatus ?? null,
                googleStatus: discErr?.googleStatus ?? null,
                failureStage: BATCH_STAGES.MODEL_DISCOVERY,
                stopReason: discErr?.stopReason || discMsg,
                discoveryStatus: batchDiscoveryStatus
              });
              classUi.batchState.statusSummary = `Batch dihentikan: ${getFriendlyErrorMessage(discCode, discMsg, discErr?.httpStatus, discErr?.googleStatus, discMsg)}`;
              void showInfoModal({
                title: discErr?.isApiKeyError ? "API Key AI Tidak Valid" : "Gagal Memeriksa Daftar Model AI",
                message: getFriendlyErrorMessage(discCode, discMsg, discErr?.httpStatus, discErr?.googleStatus, discMsg),
                buttonText: "Mengerti",
                tone: discErr?.isApiKeyError ? "danger" : "warning"
              });
              return;
            }
          }

          const resolvedBatchModel = resolveGeminiModel({
            apiKey,
            feature: "report",
            catalog: batchCatalog,
            requiresJsonSchema: false,
            requiredInputTokens: estimatedTokenNeeds.requiredInputTokens,
            requiredOutputTokens: estimatedTokenNeeds.requiredOutputTokens
          });

          if (resolvedBatchModel.mode === "manual" && resolvedBatchModel.isAvailable === false) {
            const manualMsg = resolvedBatchModel.availabilityWarning || `Model pilihan manual (${resolvedBatchModel.modelId}) tidak tersedia pada API key ini. Perbarui di Pengaturan → AI.`;
            const manualCode = resolvedBatchModel.availabilityStatus === "incompatible" ? "NO_COMPATIBLE_MODEL" : "MODEL_NOT_FOUND";
            updateDiag(BATCH_STAGES.ERROR, {
              errorCode: manualCode,
              errorMessage: manualMsg,
              compatibilityLevel: "incompatible",
              discoveryStatus: batchDiscoveryStatus,
              stopReason: manualMsg
            });
            classUi.batchState.statusSummary = `Batch dihentikan: ${manualMsg}`;
            void showInfoModal({
              title: manualCode === "NO_COMPATIBLE_MODEL" ? "Model AI Manual Tidak Kompatibel" : "Model AI Manual Tidak Tersedia",
              message: manualMsg,
              buttonText: "Mengerti",
              tone: "warning"
            });
            return;
          }

          if (resolvedBatchModel.availabilityStatus === "no_compatible_model") {
            const compatMsg = resolvedBatchModel.availabilityWarning || "Tidak ada model Gemini yang kompatibel dengan format dan kapasitas permintaan ini.";
            updateDiag(BATCH_STAGES.ERROR, {
              errorCode: "NO_COMPATIBLE_MODEL",
              errorMessage: compatMsg,
              compatibilityLevel: "incompatible",
              discoveryStatus: batchDiscoveryStatus,
              stopReason: compatMsg
            });
            classUi.batchState.statusSummary = `Batch dihentikan: ${compatMsg}`;
            void showInfoModal({
              title: "Tidak Ada Model AI Kompatibel",
              message: compatMsg,
              buttonText: "Mengerti",
              tone: "warning"
            });
            return;
          }

          activeModelId = resolvedBatchModel.modelId || DEFAULT_GEMINI_MODEL;
          activeModelMode = resolvedBatchModel.mode || "auto";
          activeCompatLevel = resolvedBatchModel.compatibilityLevel || "estimated";
          activeEp = buildGeminiEndpoint(activeModelId);

          classUi.batchState.frozenModelId = activeModelId;
          classUi.batchState.frozenModelMode = activeModelMode;
          classUi.batchState.frozenCompatibilityLevel = activeCompatLevel;
          classUi.batchState.triedModels = [activeModelId];

          updateDiag(BATCH_STAGES.BATCH_STARTED, {
            requestedModel: activeEp.apiModel,
            actualModel: activeEp.apiModel,
            apiModel: activeEp.apiModel,
            apiEndpoint: activeEp.apiEndpoint,
            modelSelectionMode: activeModelMode,
            compatibilityLevel: activeCompatLevel,
            discoveryStatus: batchDiscoveryStatus
          });
        }

        for (let i = 0; i < targetStudents.length; i++) {
          const student = targetStudents[i];

          if (batchAbortController.signal.aborted) {
            wasBatchHalted = true;
            const remainingStudents = targetStudents.slice(i);
            for (const rem of remainingStudents) {
              if (!classUi.batchState.studentStatuses[rem.id] || classUi.batchState.studentStatuses[rem.id] === "Belum diproses") {
                classUi.batchState.studentStatuses[rem.id] = "Belum diproses";
              }
            }
            syncBatchStateCounts();
            const cancelReason = "Batch dibatalkan oleh pengguna.";
            updateDiag(BATCH_STAGES.BATCH_HALTED, {
              stage: BATCH_STAGES.BATCH_HALTED,
              errorCode: "BATCH_CANCELLED",
              errorMessage: cancelReason,
              stopReason: "Batch dibatalkan oleh pengguna",
              pauseReason: cancelReason,
              resumeState: "CANCELLED",
              consecutiveHttp400Count
            });
            classUi.batchState.statusSummary = `${cancelReason} (${classUi.batchState.successCount} berhasil, ${classUi.batchState.failedCount} gagal, ${classUi.batchState.skippedCount} dilewati, ${classUi.batchState.unprocessedCount} belum diproses)`;
            break;
          }

          // Safety guard: never re-process already succeeded students
          if (classUi.batchState.studentStatuses?.[student.id] === "Berhasil") {
            continue;
          }

          const mappedIdx = batchIdsList.indexOf(student.id);
          const studentPosition = mappedIdx >= 0 ? mappedIdx + 1 : i + 1;
          const studentStartedAt = Date.now();
          classUi.batchState.currentStudentIndex = studentPosition;
          classUi.batchState.currentStudentName = student.name;

          updateDiag(BATCH_STAGES.STUDENT_SELECTED, {
            studentIndex: studentPosition,
            studentElapsedMs: null,
            initialModel: activeEp.apiModel,
            attemptedModels: [],
            cooldownModels: [],
            requestStartedAt: null,
            responseReceivedAt: null,
            elapsedMs: null,
            attemptCount: null,
            retryCount: null,
            retryExhausted: false,
            attemptHistory: [],
            stopReason: null,
            retryAttempt: 0,
            retryWaitMs: null,
            retryStartedAt: null,
            retryHttpStatus: null,
            retryReasonText: null,
            httpStatus: null,
            googleStatus: null,
            googleMessage: null,
            googleReason: null,
            googleFields: [],
            errorCode: null,
            errorMessage: null,
            failureStage: null,
            pauseReason: null,
            fallbackReason: null,
            requestBytes: null,
            requestChars: null,
            requestedModel: activeEp.apiModel,
            actualModel: activeEp.apiModel,
            apiModel: activeEp.apiModel,
            apiEndpoint: activeEp.apiEndpoint,
            modelSwitchReason: activeSwitchReason
          });

          render();
          if (actions?.requestAppRender) {
            actions.requestAppRender();
          }

          updateDiag(BATCH_STAGES.CONTEXT_BUILDING);
          render();
          if (actions?.requestAppRender) {
            actions.requestAppRender();
          }

          let reportContext = null;
          let selectedAssessments = [];
          let selectedGrowth = [];
          let selectedObs = [];
          let totalSources = 0;

          try {
            // Build data selections for student (isolated per student)
            selectedAssessments = (state.assessmentResults || [])
              .map((r) => {
                if (r.studentId !== student.id) return null;
                const sess = (state.assessmentSessions || []).find((as) => as.id === r.assessmentSessionId);
                if (!sess || sess.classId !== classRoom.id) return null;
                if (!effectiveSessionIdSet.has(sess.id)) {
                  return null;
                }
                const def = (state.assessmentDefinitions || []).find((d) => d.id === (sess.definitionId || r.definitionId));
                return { result: r, assessmentSession: sess, definition: def, date: sess.date || r.recordedAt || "" };
              })
              .filter(Boolean);

            selectedGrowth = sourceSelection.includeGrowth
              ? (state.growthRecords || []).filter((g) => g.studentId === student.id)
              : [];

            selectedObs = sourceSelection.includeObservations
              ? (state.studentObservations || []).filter((o) => o.studentId === student.id)
              : [];

            updateDiag(BATCH_STAGES.CONTEXT_READY, {
              assessmentCount: selectedAssessments.length,
              growthCount: selectedGrowth.length,
              observationCount: selectedObs.length
            });

            totalSources = selectedAssessments.length + selectedGrowth.length + selectedObs.length;

            if (totalSources === 0) {
              classUi.batchState.studentStatuses[student.id] = "Dilewati — data tidak tersedia";
              syncBatchStateCounts();
              updateDiag(BATCH_STAGES.STUDENT_DONE);
              continue;
            }

            reportContext = buildSelectedReportContext({
              student,
              classRoom,
              assessmentSelections: selectedAssessments,
              growthSelections: selectedGrowth,
              observationSelections: selectedObs,
              allGrowthRecords: state.growthRecords || [],
              reportDetails: classUi.batchState.frozenReportDetails,
              scoringConfig: classUi.batchState.frozenScoringConfig || frozenScoringConfig
            });
          } catch (ctxErr) {
            console.error("[BATCH CONTEXT BUILD ERROR]");
            const ctxMsg = ctxErr?.message || "Gagal menyusun konteks data siswa";
            updateDiag(BATCH_STAGES.ERROR, {
              errorCode: "CONTEXT_BUILD_ERROR",
              errorMessage: ctxMsg,
              failureStage: BATCH_STAGES.CONTEXT_BUILDING,
              stopReason: "Kesalahan penyusunan data konteks siswa (terisolasi pada siswa ini)"
            });
            classUi.batchState.diagnostic.lastFailure = {
              studentIndex: studentPosition,
              stage: BATCH_STAGES.CONTEXT_BUILDING,
              lastCompletedStage: classUi.batchState.diagnostic.lastCompletedStage,
              errorCode: "CONTEXT_BUILD_ERROR",
              errorMessage: ctxMsg,
              httpStatus: null,
              googleStatus: null,
              googleMessage: null,
              googleReason: null,
              googleFields: [],
              failureStage: BATCH_STAGES.CONTEXT_BUILDING,
              consecutiveHttp400Count,
              attemptCount: 0,
              retryCount: 0,
              retryExhausted: false,
              attemptHistory: [],
              stopReason: "Kesalahan penyusunan data konteks siswa (terisolasi pada siswa ini)",
              requestedModel: activeEp.apiModel,
              actualModel: activeEp.apiModel,
              modelSelectionMode: activeModelMode,
              modelSwitchReason: activeSwitchReason,
              apiModel: activeEp.apiModel,
              apiEndpoint: activeEp.apiEndpoint,
              requestBytes: null,
              requestChars: null,
              requestStartedAt: null,
              responseReceivedAt: null,
              elapsedMs: null
            };
            classUi.batchState.studentStatuses[student.id] = `Gagal — ${getFriendlyErrorMessage("CONTEXT_BUILD_ERROR", ctxMsg)}`;
            syncBatchStateCounts();
            continue;
          }

          try {
            let reqStartTime = null;
            const draft = await generateStudentReportWithAI({
              apiKey,
              reportContext,
              signal: batchAbortController.signal,
              retryOptions: actions?.aiRetryOptions,
              queueScope: batchScopeId,
              queueOptions: actions?.aiQueueOptions,
              modelId: activeEp.apiModel,
              modelMode: activeModelMode,
              allowAutoModelFallback: true,
              excludeModelIds: Array.from(failedModelIds),
              discoveryOptions: { autoDiscover: actions?.aiDiscoveryOptions?.autoDiscover !== false },
              onDiagnosticStage: (stageName, meta = {}) => {
                const stageModel = meta?.actualModel || meta?.apiModel || activeEp.apiModel;
                const stageEndpoint = meta?.apiEndpoint || activeEp.apiEndpoint;
                if (stageName === "RATE_LIMIT_COOLDOWN_WAITING") {
                  updateDiag(BATCH_STAGES.RATE_LIMIT_COOLDOWN_WAITING, {
                    queueStatus: "COOLDOWN_WAIT",
                    cooldownWaitMs: meta?.cooldownWaitMs ?? null,
                    cooldownUntilMs: meta?.cooldownUntilMs ?? null,
                    retryAfterSeconds: meta?.retryAfterSeconds ?? null,
                    rateLimitCategory: meta?.rateLimitCategory ?? null,
                    requestedModel: meta?.requestedModel || activeEp.apiModel,
                    actualModel: stageModel,
                    initialModel: meta?.initialModel || activeEp.apiModel,
                    attemptedModels: meta?.attemptedModels || [],
                    cooldownModels: meta?.cooldownModels || [],
                    fallbackReason: meta?.fallbackReason || null,
                    apiModel: stageModel,
                    apiEndpoint: stageEndpoint
                  });
                } else if (stageName === "QUEUE_WAITING") {
                  updateDiag(BATCH_STAGES.QUEUE_WAITING, {
                    queueStatus: meta?.queueStatus || "QUEUED",
                    queuePosition: meta?.queuePosition ?? null,
                    queueLength: meta?.queueLength ?? null,
                    pacingMs: meta?.pacingMs ?? null,
                    requestBytes: meta?.requestBytes ?? null,
                    requestChars: meta?.requestChars ?? null,
                    requestedModel: meta?.requestedModel || activeEp.apiModel,
                    actualModel: stageModel,
                    initialModel: meta?.initialModel || activeEp.apiModel,
                    attemptedModels: meta?.attemptedModels || [],
                    cooldownModels: meta?.cooldownModels || [],
                    fallbackReason: meta?.fallbackReason || null,
                    modelSelectionMode: meta?.modelSelectionMode || activeModelMode,
                    modelSwitchReason: meta?.modelSwitchReason ?? activeSwitchReason,
                    apiModel: stageModel,
                    apiEndpoint: stageEndpoint
                  });
                } else if (stageName === "QUEUE_PACING_WAITING") {
                  updateDiag(BATCH_STAGES.QUEUE_PACING_WAITING, {
                    queueStatus: meta?.queueStatus || "PACING_WAIT",
                    queuePosition: meta?.queuePosition ?? 1,
                    queueLength: meta?.queueLength ?? null,
                    pacingMs: meta?.pacingMs ?? null,
                    pacingWaitMs: meta?.pacingWaitMs ?? null,
                    pacingStartedAt: meta?.pacingStartedAt || new Date().toISOString(),
                    requestBytes: meta?.requestBytes ?? null,
                    requestChars: meta?.requestChars ?? null,
                    requestedModel: meta?.requestedModel || activeEp.apiModel,
                    actualModel: stageModel,
                    initialModel: meta?.initialModel || activeEp.apiModel,
                    attemptedModels: meta?.attemptedModels || [],
                    cooldownModels: meta?.cooldownModels || [],
                    fallbackReason: meta?.fallbackReason || null,
                    modelSelectionMode: meta?.modelSelectionMode || activeModelMode,
                    modelSwitchReason: meta?.modelSwitchReason ?? activeSwitchReason,
                    apiModel: stageModel,
                    apiEndpoint: stageEndpoint
                  });
                } else if (stageName === "API_REQUEST_START") {
                  reqStartTime = Date.now();
                  updateDiag(BATCH_STAGES.API_REQUEST_START, {
                    queueStatus: meta?.queueStatus || "ACTIVE",
                    pacingMs: meta?.pacingMs ?? null,
                    pacingWaitMs: null,
                    pacingStartedAt: null,
                    requestStartedAt: new Date(reqStartTime).toISOString(),
                    responseReceivedAt: null,
                    elapsedMs: null,
                    httpStatus: null,
                    googleStatus: null,
                    retryAttempt: meta?.retryAttempt ?? 0,
                    maxRetries: meta?.maxRetries ?? 3,
                    retryWaitMs: null,
                    retryStartedAt: null,
                    retryHttpStatus: null,
                    retryReasonText: null,
                    attemptCount: meta?.attempt ?? null,
                    attemptHistory: Array.isArray(meta?.attemptHistory) ? meta.attemptHistory : [],
                    requestBytes: meta?.requestBytes ?? null,
                    requestChars: meta?.requestChars ?? null,
                    requestedModel: meta?.requestedModel || activeEp.apiModel,
                    actualModel: stageModel,
                    initialModel: meta?.initialModel || activeEp.apiModel,
                    attemptedModels: meta?.attemptedModels || [],
                    cooldownModels: meta?.cooldownModels || [],
                    fallbackReason: meta?.fallbackReason || null,
                    modelSelectionMode: meta?.modelSelectionMode || activeModelMode,
                    modelSwitchReason: meta?.modelSwitchReason ?? activeSwitchReason,
                    apiModel: stageModel,
                    apiEndpoint: stageEndpoint
                  });
                } else if (stageName === "API_WAITING") {
                  updateDiag(BATCH_STAGES.API_WAITING, {
                    attemptCount: meta?.attempt ?? null,
                    attemptHistory: Array.isArray(meta?.attemptHistory) ? meta.attemptHistory : []
                  });
                } else if (stageName === "API_RETRY_WAITING") {
                  updateDiag(BATCH_STAGES.API_RETRY_WAITING, {
                    retryAttempt: meta?.retryAttempt ?? 1,
                    maxRetries: meta?.maxRetries ?? 3,
                    retryWaitMs: meta?.waitMs ?? null,
                    retryStartedAt: meta?.retryStartedAt || new Date().toISOString(),
                    retryHttpStatus: meta?.httpStatus ?? null,
                    retryReasonText: meta?.reasonText || getRetryReasonText(meta?.httpStatus),
                    httpStatus: meta?.httpStatus ?? null,
                    googleStatus: meta?.googleStatus ?? null,
                    attemptHistory: Array.isArray(meta?.attemptHistory) ? meta.attemptHistory : []
                  });
                } else if (stageName === "API_RESPONSE_RECEIVED") {
                  const now = Date.now();
                  updateDiag(BATCH_STAGES.API_RESPONSE_RECEIVED, {
                    responseReceivedAt: new Date(now).toISOString(),
                    elapsedMs: meta?.elapsedMs ?? (reqStartTime ? (now - reqStartTime) : null),
                    studentElapsedMs: now - studentStartedAt,
                    httpStatus: meta?.httpStatus ?? null,
                    attemptCount: meta?.attempt ?? null,
                    requestedModel: meta?.requestedModel || activeEp.apiModel,
                    actualModel: stageModel,
                    modelSelectionMode: meta?.modelSelectionMode || activeModelMode,
                    modelSwitchReason: meta?.modelSwitchReason ?? activeSwitchReason,
                    apiModel: stageModel,
                    apiEndpoint: stageEndpoint
                  });
                } else if (stageName === "RESPONSE_PARSING") {
                  updateDiag(BATCH_STAGES.RESPONSE_PARSING);
                }
                render();
                if (actions?.requestAppRender) {
                  actions.requestAppRender();
                }
              }
            });
            consecutiveServerErrorCount = 0;

            if (draft && typeof draft === "object") {
              const successfulModelId = draft._aiMetadata?.model || activeEp.apiModel;
              const attemptedModels = Array.isArray(draft._aiMetadata?.attemptedModels)
                ? draft._aiMetadata.attemptedModels
                : [activeEp.apiModel];
              for (const attemptedModel of attemptedModels) {
                if (attemptedModel !== successfulModelId) failedModelIds.add(attemptedModel);
              }
              failedModelIds.delete(successfulModelId);
              classUi.batchState.failedModels = Array.from(failedModelIds);
              classUi.batchState.triedModels = Array.from(
                new Set([...(classUi.batchState.triedModels || []), ...attemptedModels])
              );
              activeModelId = successfulModelId;
              activeEp = buildGeminiEndpoint(successfulModelId);
              activeSwitchReason = draft._aiMetadata?.fallbackReason || null;
              classUi.batchState.frozenModelId = successfulModelId;
              classUi.batchState.modelSwitchReason = activeSwitchReason;
              updateDiag(BATCH_STAGES.REPORT_SAVING);
              render();
              if (actions?.requestAppRender) {
                actions.requestAppRender();
              }

              const key = getPendingKey(student.id, classRoom.id, classUi.batchState.academicYearId, classUi.batchState.semesterId);
              if (workspaceSignal?.aborted) break;
              pendingReports.set(key, { draft, reportContext });

              const responseMetadata = draft._aiMetadata || {
                model: activeEp.apiModel,
                requestedModel: activeEp.apiModel,
                selectionMode: activeModelMode,
                modelSwitchReason: activeSwitchReason,
                apiEndpoint: activeEp.apiEndpoint
              };
              const aiMetadata = {
                model: responseMetadata.model,
                requestedModel: responseMetadata.requestedModel,
                selectionMode: responseMetadata.selectionMode,
                modelSwitchReason: responseMetadata.modelSwitchReason,
                compatibilityLevel: responseMetadata.compatibilityLevel,
                discoveryStatus: responseMetadata.discoveryStatus,
                apiEndpoint: responseMetadata.apiEndpoint
              };

              let saveResult = { success: false, error: new Error("saveStudentReport is not defined") };
              if (actions?.saveStudentReport) {
                saveResult = await actions.saveStudentReport({
                  studentId: student.id,
                  classId: classRoom.id,
                  academicYearId: classUi.batchState.academicYearId,
                  semesterId: classUi.batchState.semesterId,
                  reportContext,
                  draft,
                  aiMetadata
                });
              }

              if (saveResult && saveResult.success) {
                pendingReports.delete(key);
                classUi.batchState.studentStatuses[student.id] = "Berhasil";
                syncBatchStateCounts();
                consecutiveHttp400Count = 0;
                classUi.batchState.consecutiveHttp400Count = 0;
                updateDiag(BATCH_STAGES.STUDENT_DONE, {
                  consecutiveHttp400Count: 0,
                  studentElapsedMs: Date.now() - studentStartedAt,
                  elapsedMs: draft._aiMetadata?.totalElapsedMs ?? null,
                  attemptCount: draft._aiMetadata?.attemptCount ?? null,
                  retryCount: draft._aiMetadata?.retryCount ?? null,
                  attemptHistory: draft._aiMetadata?.attemptHistory || [],
                  actualModel: successfulModelId,
                  apiModel: successfulModelId,
                  attemptedModels,
                  cooldownModels: draft._aiMetadata?.cooldownModels || [],
                  fallbackReason: draft._aiMetadata?.fallbackReason || null
                });
              } else {
                consecutiveHttp400Count = 0;
                classUi.batchState.consecutiveHttp400Count = 0;
                classUi.batchState.studentStatuses[student.id] = "Gagal simpan";
                syncBatchStateCounts();
                updateDiag(BATCH_STAGES.ERROR, {
                  errorCode: "SAVE_ERROR",
                  errorMessage: saveResult?.error?.message || "Gagal menyimpan laporan ke penyimpanan lokal",
                  failureStage: BATCH_STAGES.REPORT_SAVING,
                  stopReason: "Gagal menyimpan laporan ke penyimpanan lokal",
                  consecutiveHttp400Count: 0
                });
                classUi.batchState.diagnostic.lastFailure = {
                  studentIndex: studentPosition,
                  stage: BATCH_STAGES.REPORT_SAVING,
                  lastCompletedStage: BATCH_STAGES.RESPONSE_PARSING,
                  errorCode: "SAVE_ERROR",
                  errorMessage: saveResult?.error?.message || "Gagal menyimpan laporan ke penyimpanan lokal",
                  httpStatus: classUi.batchState.diagnostic.httpStatus,
                  googleStatus: null,
                  failureStage: BATCH_STAGES.REPORT_SAVING,
                  consecutiveHttp400Count: 0,
                  attemptCount: classUi.batchState.diagnostic.attemptCount,
                  retryCount: classUi.batchState.diagnostic.retryCount,
                  retryExhausted: false,
                  attemptHistory: Array.isArray(classUi.batchState.diagnostic.attemptHistory)
                    ? classUi.batchState.diagnostic.attemptHistory
                    : [],
                  stopReason: "Gagal menyimpan laporan ke penyimpanan lokal",
                  requestedModel: activeEp.apiModel,
                  actualModel: activeEp.apiModel,
                  modelSelectionMode: activeModelMode,
                  modelSwitchReason: activeSwitchReason,
                  apiModel: activeEp.apiModel,
                  apiEndpoint: activeEp.apiEndpoint,
                  requestBytes: classUi.batchState.diagnostic.requestBytes,
                  requestChars: classUi.batchState.diagnostic.requestChars,
                  requestStartedAt: classUi.batchState.diagnostic.requestStartedAt,
                  responseReceivedAt: classUi.batchState.diagnostic.responseReceivedAt,
                  elapsedMs: classUi.batchState.diagnostic.elapsedMs
                };
              }
            } else {
              consecutiveHttp400Count = 0;
              classUi.batchState.consecutiveHttp400Count = 0;
              classUi.batchState.studentStatuses[student.id] = "Gagal — respon AI tidak valid";
              syncBatchStateCounts();
              updateDiag(BATCH_STAGES.ERROR, {
                errorCode: "INVALID_AI_RESPONSE",
                errorMessage: "Format respon AI tidak valid",
                failureStage: BATCH_STAGES.RESPONSE_PARSING,
                stopReason: "Format respon AI tidak valid",
                consecutiveHttp400Count: 0
              });
              classUi.batchState.diagnostic.lastFailure = {
                studentIndex: studentPosition,
                stage: BATCH_STAGES.ERROR,
                lastCompletedStage: classUi.batchState.diagnostic.lastCompletedStage,
                errorCode: "INVALID_AI_RESPONSE",
                errorMessage: "Format respon AI tidak valid",
                httpStatus: classUi.batchState.diagnostic.httpStatus,
                googleStatus: null,
                failureStage: BATCH_STAGES.RESPONSE_PARSING,
                consecutiveHttp400Count: 0,
                attemptCount: classUi.batchState.diagnostic.attemptCount,
                retryCount: classUi.batchState.diagnostic.retryCount,
                retryExhausted: false,
                attemptHistory: Array.isArray(classUi.batchState.diagnostic.attemptHistory)
                  ? classUi.batchState.diagnostic.attemptHistory
                  : [],
                stopReason: "Format respon AI tidak valid",
                requestedModel: activeEp.apiModel,
                actualModel: activeEp.apiModel,
                modelSelectionMode: activeModelMode,
                modelSwitchReason: activeSwitchReason,
                apiModel: activeEp.apiModel,
                apiEndpoint: activeEp.apiEndpoint,
                requestBytes: classUi.batchState.diagnostic.requestBytes,
                requestChars: classUi.batchState.diagnostic.requestChars,
                requestStartedAt: classUi.batchState.diagnostic.requestStartedAt,
                responseReceivedAt: classUi.batchState.diagnostic.responseReceivedAt,
                elapsedMs: classUi.batchState.diagnostic.elapsedMs
              };
            }
          } catch (err) {
            if (err?.isCancelled || err?.code === "BATCH_CANCELLED" || batchAbortController.signal.aborted) {
              wasBatchHalted = true;
              const remainingStudents = targetStudents.slice(i);
              for (const rem of remainingStudents) {
                if (!classUi.batchState.studentStatuses[rem.id] || classUi.batchState.studentStatuses[rem.id] === "Belum diproses") {
                  classUi.batchState.studentStatuses[rem.id] = "Belum diproses";
                }
              }
              syncBatchStateCounts();
              const cancelReason = "Batch dibatalkan oleh pengguna.";
              updateDiag(BATCH_STAGES.BATCH_HALTED, {
                stage: BATCH_STAGES.BATCH_HALTED,
                errorCode: "BATCH_CANCELLED",
                errorMessage: cancelReason,
                stopReason: err?.stopReason || "Batch dibatalkan oleh pengguna",
                pauseReason: cancelReason,
                resumeState: "CANCELLED",
                attemptCount: err?.attemptCount ?? null,
                retryCount: err?.retryCount ?? null,
                retryExhausted: false,
                attemptHistory: Array.isArray(err?.attemptHistory) ? err.attemptHistory : [],
                elapsedMs: err?.totalElapsedMs ?? err?.elapsedMs ?? classUi.batchState.diagnostic?.elapsedMs ?? null,
                consecutiveHttp400Count
              });
              classUi.batchState.statusSummary = `${cancelReason} (${classUi.batchState.successCount} berhasil, ${classUi.batchState.failedCount} gagal, ${classUi.batchState.skippedCount} dilewati, ${classUi.batchState.unprocessedCount} belum diproses)`;
              break;
            }

            console.error("[BATCH REPORT AI ERROR]");
            const isKeyError = err?.isApiKeyError || err?.code === "AUTH_ERROR";
            const isTimeout = err?.code === "AI_REQUEST_TIMEOUT" || (err?.message && err.message.includes("timed out"));
            const httpStatus = err?.httpStatus || err?.status || (err?.message && err.message.match(/HTTP\s*(\d{3})/i)?.[1] ? Number(err.message.match(/HTTP\s*(\d{3})/i)[1]) : null);
            const googleStatus = err?.googleStatus || null;
            const googleMessage = err?.googleMessage || null;
            const googleReason = err?.googleReason || null;
            const googleFields = Array.isArray(err?.googleFields) ? err.googleFields : [];
            const is400InvalidArgument = (httpStatus === 400 || err?.code === "INVALID_ARGUMENT") &&
              (err?.code === "INVALID_ARGUMENT" || googleStatus === "INVALID_ARGUMENT" || /INVALID_ARGUMENT/i.test(err?.message || ""));

            const isQuotaExhausted = Boolean(err?.isQuotaExhausted || err?.code === "QUOTA_EXHAUSTED");
            const rateLimitCategory = err?.rateLimitCategory || (isQuotaExhausted ? "quota_billing" : (httpStatus === 429 ? "rate_limit_per_minute" : null));
            const retryAfterSeconds = err?.retryAfterSeconds ?? null;
            const isModelCompatErr = Boolean(err?.isModelCompatibilityError);
            const compatibilityLevel = err?.compatibilityLevel || activeCompatLevel || null;
            const discoveryStatus = err?.discoveryStatus || batchDiscoveryStatus || null;

            let errorCode;
            if (isKeyError) {
              errorCode = "AUTH_ERROR";
            } else if (isTimeout) {
              errorCode = "AI_REQUEST_TIMEOUT";
            } else if (err?.code === "NO_COMPATIBLE_MODEL" || err?.code === "INVALID_AI_RESPONSE" || err?.code === "NETWORK_ERROR") {
              errorCode = err.code;
            } else if (isQuotaExhausted) {
              errorCode = "QUOTA_EXHAUSTED";
            } else if (is400InvalidArgument) {
              errorCode = "INVALID_ARGUMENT";
            } else if (httpStatus === 400) {
              errorCode = "HTTP_400_ERROR";
            } else if (httpStatus === 404) {
              errorCode = "MODEL_NOT_FOUND";
            } else if (httpStatus === 429) {
              errorCode = "RATE_LIMIT_EXCEEDED";
            } else if (httpStatus >= 500) {
              errorCode = "AI_SERVER_ERROR";
            } else {
              errorCode = err?.code || "AI_REQUEST_ERROR";
            }

            const errorMessage = err?.message || "Error network/API";
            const failureStage = classUi.batchState.diagnostic?.stage || BATCH_STAGES.ERROR;
            const resolvedElapsedMs = err?.totalElapsedMs ?? err?.elapsedMs ?? classUi.batchState.diagnostic?.elapsedMs ?? null;
            const attemptCount = err?.attemptCount ?? classUi.batchState.diagnostic?.attemptCount ?? null;
            const retryCount = err?.retryCount ?? classUi.batchState.diagnostic?.retryCount ?? null;
            const retryExhausted = Boolean(err?.retryExhausted);
            const attemptHistory = Array.isArray(err?.attemptHistory)
              ? err.attemptHistory
              : (Array.isArray(classUi.batchState.diagnostic?.attemptHistory) ? classUi.batchState.diagnostic.attemptHistory : []);
            const stopReason = err?.stopReason || null;
            const failedModel = err?.actualModel || err?.apiModel || activeEp.apiModel;
            const failedEndpoint = err?.apiEndpoint || activeEp.apiEndpoint;

            if (httpStatus === 404 || isModelCompatErr) {
              hasModelCompatFailureInRun = true;
              classUi.batchState.frozenCompatibilityLevel = "incompatible";
            }

            if (is400InvalidArgument) {
              consecutiveHttp400Count++;
            } else {
              consecutiveHttp400Count = 0;
            }
            classUi.batchState.consecutiveHttp400Count = consecutiveHttp400Count;
            if (isTimeout || httpStatus >= 500) {
              consecutiveServerErrorCount++;
            } else if (httpStatus != null) {
              consecutiveServerErrorCount = 0;
            }
            const attemptedModels = Array.isArray(err?.attemptedModels) ? err.attemptedModels : [];
            const failedCandidate = Boolean(
              err?.allCandidatesFailed ||
              isModelCompatErr ||
              isTimeout ||
              [502, 503, 504].includes(Number(httpStatus))
            );
            if (failedCandidate) {
              for (const attemptedModel of attemptedModels) failedModelIds.add(attemptedModel);
            }
            classUi.batchState.failedModels = Array.from(failedModelIds);
            classUi.batchState.triedModels = Array.from(
              new Set([...(classUi.batchState.triedModels || []), ...attemptedModels])
            );

            updateDiag(BATCH_STAGES.ERROR, {
              errorCode,
              errorMessage,
              httpStatus,
              googleStatus,
              googleMessage,
              googleReason,
              googleFields,
              failureStage,
              consecutiveHttp400Count,
              elapsedMs: resolvedElapsedMs,
              studentElapsedMs: Date.now() - studentStartedAt,
              attemptCount,
              retryCount,
              retryExhausted,
              attemptHistory,
              stopReason,
              retryAfterSeconds,
              isQuotaExhausted,
              rateLimitCategory,
              compatibilityLevel: isModelCompatErr ? "incompatible" : compatibilityLevel,
              discoveryStatus,
              isModelCompatibilityError: isModelCompatErr,
              requestedModel: err?.requestedModel || activeEp.apiModel,
              actualModel: failedModel,
              initialModel: err?.initialModel || activeEp.apiModel,
              attemptedModels,
              cooldownModels: err?.cooldownModels || [],
              fallbackReason: err?.fallbackReason || null,
              modelSelectionMode: err?.modelSelectionMode || activeModelMode,
              modelSwitchReason: err?.modelSwitchReason ?? activeSwitchReason,
              apiModel: failedModel,
              apiEndpoint: failedEndpoint,
              requestBytes: err?.requestBytes ?? classUi.batchState.diagnostic?.requestBytes,
              requestChars: err?.requestChars ?? classUi.batchState.diagnostic?.requestChars
            });

            classUi.batchState.diagnostic.lastFailure = {
              studentIndex: studentPosition,
              stage: failureStage,
              lastCompletedStage: classUi.batchState.diagnostic.lastCompletedStage,
              errorCode,
              errorMessage,
              httpStatus,
              googleStatus,
              googleMessage,
              googleReason,
              googleFields,
              failureStage,
              consecutiveHttp400Count,
              attemptCount,
              retryCount,
              retryExhausted,
              attemptHistory,
              stopReason,
              retryAfterSeconds,
              isQuotaExhausted,
              rateLimitCategory,
              compatibilityLevel: isModelCompatErr ? "incompatible" : compatibilityLevel,
              discoveryStatus,
              isModelCompatibilityError: isModelCompatErr,
              requestedModel: err?.requestedModel || activeEp.apiModel,
              actualModel: failedModel,
              modelSelectionMode: err?.modelSelectionMode || activeModelMode,
              modelSwitchReason: err?.modelSwitchReason ?? activeSwitchReason,
              apiModel: failedModel,
              apiEndpoint: failedEndpoint,
              requestBytes: err?.requestBytes ?? classUi.batchState.diagnostic?.requestBytes,
              requestChars: err?.requestChars ?? classUi.batchState.diagnostic?.requestChars,
              requestStartedAt: classUi.batchState.diagnostic.requestStartedAt,
              responseReceivedAt: classUi.batchState.diagnostic.responseReceivedAt,
              elapsedMs: resolvedElapsedMs
            };

            classUi.batchState.studentStatuses[student.id] = `Gagal — ${getFriendlyErrorMessage(errorCode, errorMessage, httpStatus, googleStatus, googleMessage, { retryAfterSeconds, isQuotaExhausted, rateLimitCategory })}`;
            syncBatchStateCounts();

            if (isKeyError) {
              clearBatchTimer();
              const remainingStudents = targetStudents.slice(i + 1);
              for (const rem of remainingStudents) {
                if (!classUi.batchState.studentStatuses[rem.id] || classUi.batchState.studentStatuses[rem.id] === "Belum diproses") {
                  classUi.batchState.studentStatuses[rem.id] = "Belum diproses";
                }
              }
              syncBatchStateCounts();
              classUi.batchState.isBatchGenerating = false;
              classUi.batchState.statusSummary = "API key tidak valid. Periksa di Pengaturan → AI.";
              void showInfoModal({
                title: "API Key AI Tidak Valid",
                message: getFriendlyErrorMessage(errorCode, errorMessage, httpStatus, googleStatus, googleMessage),
                buttonText: "Mengerti",
                tone: "danger"
              });
              render();
              if (actions?.requestAppRender) {
                actions.requestAppRender();
              }
              return;
            }

            const isTransientRetryExhausted = isRetryableGeminiHttpStatus(httpStatus) &&
              (retryExhausted || (retryCount ?? 0) >= 3 || httpStatus === 503);

            if (
              err?.allCandidatesFailed ||
              err?.code === "NETWORK_ERROR" ||
              isTransientRetryExhausted ||
              consecutiveHttp400Count >= 3 ||
              httpStatus === 429 ||
              consecutiveServerErrorCount >= 3
            ) {
              wasBatchHalted = true;
              const waitHint = retryAfterSeconds != null && retryAfterSeconds > 0
                ? ` Tunggu sekitar ${retryAfterSeconds} detik sebelum melanjutkan.`
                : " Tunggu sebentar sebelum melanjutkan.";
              let haltReason;
              if (httpStatus === 429) {
                if (rateLimitCategory === "quota_billing") {
                  haltReason = "Batch dihentikan: kuota atau billing API key Gemini tidak mencukupi (HTTP 429). Periksa paket dan penagihan proyek Anda.";
                } else if (rateLimitCategory === "quota_daily_exhausted") {
                  haltReason = "Batch dihentikan: kuota harian API key Gemini habis (HTTP 429). Coba lagi setelah kuota harian direset atau gunakan API key lain.";
                } else if (rateLimitCategory === "quota_unidentified") {
                  haltReason = `Batch dihentikan sementara: batas permintaan atau kuota AI tercapai (HTTP 429, kategori kuota belum teridentifikasi).${waitHint}`;
                } else {
                  haltReason = `Batch dihentikan sementara: batas permintaan per menit tercapai (HTTP 429).${waitHint}`;
                }
              } else if (err?.allCandidatesFailed) {
                haltReason = "Batch dijeda: semua model kompatibel yang dicoba gagal untuk siswa ini. Coba lanjutkan setelah model pulih atau daftar model diperbarui.";
              } else if (err?.code === "NETWORK_ERROR") {
                haltReason = "Batch dijeda karena koneksi AI tidak tersedia. Periksa koneksi internet sebelum melanjutkan.";
              } else if (isTransientRetryExhausted) {
                haltReason = `Batch dijeda: layanan AI tetap tidak tersedia setelah ${retryCount || 3} percobaan ulang (HTTP ${httpStatus}). Lanjutkan saat layanan kembali normal.`;
              } else if (consecutiveServerErrorCount >= 3) {
                haltReason = "Batch dihentikan: layanan AI gagal merespons tiga permintaan berturut-turut. Coba lanjutkan nanti.";
              } else {
                haltReason = `Batch dihentikan: permintaan AI ditolak berulang (${consecutiveHttp400Count} kegagalan HTTP 400 berturut-turut).`;
              }
              const remainingStudents = targetStudents.slice(i + 1);
              for (const rem of remainingStudents) {
                if (!classUi.batchState.studentStatuses[rem.id] || classUi.batchState.studentStatuses[rem.id] === "Belum diproses") {
                  classUi.batchState.studentStatuses[rem.id] = "Belum diproses";
                }
              }
              syncBatchStateCounts();

              let batchRecoveryStatus = null;
              if (httpStatus === 429 || isQuotaExhausted) {
                batchRecoveryStatus = isQuotaExhausted ? "HALTED_QUOTA_EXHAUSTED" : "HALTED_RATE_LIMIT";
                classUi.batchState.modelRecovery = {
                  canOfferModelSwitch: false,
                  isQuotaExhausted: Boolean(isQuotaExhausted),
                  isRateLimited: true,
                  rateLimitCategory,
                  reasonText: haltReason
                };
              } else if (err?.allCandidatesFailed || isTimeout || isTransientRetryExhausted || (consecutiveHttp400Count >= 3 && hasModelCompatFailureInRun)) {
                batchRecoveryStatus = "AWAITING_MODEL_RECOVERY_CONSENT";
                const tried = classUi.batchState.triedModels || [failedModel];
                let refreshedCatalog = null;
                if ((httpStatus === 404 || errorCode === "MODEL_NOT_FOUND") && actions?.aiDiscoveryOptions?.autoDiscover !== false && hasPersistentCatalogStorage()) {
                  try {
                    refreshedCatalog = await ensureGeminiModelCatalog({
                      apiKey,
                      forceRefresh: true,
                      timeoutMs: actions?.aiDiscoveryOptions?.timeoutMs || DEFAULT_DISCOVERY_TIMEOUT_MS
                    });
                  } catch {
                    refreshedCatalog = null;
                  }
                }
                const candidates = getAlternativeModelCandidates({
                  apiKey,
                  excludeModelIds: tried,
                  catalog: refreshedCatalog,
                  requiredInputTokens: estimatedTokenNeeds.requiredInputTokens,
                  requiredOutputTokens: estimatedTokenNeeds.requiredOutputTokens
                });
                classUi.batchState.modelRecovery = {
                  canOfferModelSwitch: true,
                  isQuotaExhausted: false,
                  isRateLimited: false,
                  failedModelId: failedModel,
                  reasonText: candidates.length > 0
                    ? `Model ${failedModel} gagal memproses (${httpStatus}). Anda dapat memilih model alternatif untuk melanjutkan siswa yang gagal dan belum diproses.`
                    : `Model ${failedModel} gagal memproses (${httpStatus}) dan belum ada model alternatif kompatibel yang siap digunakan. Perbarui daftar model atau coba lagi nanti.`,
                  triedModels: tried,
                  candidates,
                  selectedModelId: candidates[0]?.id || ""
                };
              }

              updateDiag(BATCH_STAGES.BATCH_HALTED, {
                stage: BATCH_STAGES.BATCH_HALTED,
                errorCode,
                errorMessage: haltReason,
                stopReason: stopReason || haltReason,
                pauseReason: haltReason,
                resumeState: "FAILED_AND_UNPROCESSED_REMAIN",
                batchRecoveryStatus,
                rateLimitCategory,
                consecutiveHttp400Count
              });

              classUi.batchState.statusSummary = `${haltReason} (${classUi.batchState.successCount} berhasil, ${classUi.batchState.failedCount} gagal, ${classUi.batchState.skippedCount} dilewati, ${classUi.batchState.unprocessedCount} belum diproses)`;
              break;
            }
          }
        }

        if (!wasBatchHalted) {
          if (hasModelCompatFailureInRun && !classUi.batchState.modelRecovery) {
            const tried = classUi.batchState.triedModels || [activeEp.apiModel];
            let refreshedCatalog = null;
            if (actions?.aiDiscoveryOptions?.autoDiscover !== false && hasPersistentCatalogStorage()) {
              try {
                refreshedCatalog = await ensureGeminiModelCatalog({
                  apiKey,
                  forceRefresh: true,
                  timeoutMs: actions?.aiDiscoveryOptions?.timeoutMs || DEFAULT_DISCOVERY_TIMEOUT_MS
                });
              } catch {
                refreshedCatalog = null;
              }
            }
            const candidates = getAlternativeModelCandidates({
              apiKey,
              excludeModelIds: tried,
              catalog: refreshedCatalog,
              requiredInputTokens: estimatedTokenNeeds.requiredInputTokens,
              requiredOutputTokens: estimatedTokenNeeds.requiredOutputTokens
            });
            classUi.batchState.modelRecovery = {
              canOfferModelSwitch: true,
              isQuotaExhausted: false,
              isRateLimited: false,
              failedModelId: activeEp.apiModel,
              reasonText: candidates.length > 0
                ? `Model ${activeEp.apiModel} tidak tersedia atau tidak kompatibel. Pilih model alternatif untuk mencoba ulang siswa yang gagal.`
                : `Model ${activeEp.apiModel} tidak tersedia atau tidak kompatibel dan belum ada model alternatif yang kompatibel.`,
              triedModels: tried,
              candidates,
              selectedModelId: candidates[0]?.id || ""
            };
          }
          updateDiag(BATCH_STAGES.BATCH_DONE, {
            batchRecoveryStatus: classUi.batchState.modelRecovery?.canOfferModelSwitch
              ? "AWAITING_MODEL_RECOVERY_CONSENT"
              : (isModelRecoveryContinue ? "MODEL_SWITCH_COMPLETED" : classUi.batchState.diagnostic?.batchRecoveryStatus || null),
            pauseReason: null,
            resumeState: classUi.batchState.unprocessedCount > 0 ? "RESUMABLE" : "COMPLETE"
          });
          clearBatchTimer();
          syncBatchStateCounts();
          if (classUi.batchState.unprocessedCount > 0) {
            classUi.batchState.statusSummary = `Ringkasan: ${classUi.batchState.successCount} berhasil, ${classUi.batchState.failedCount} gagal, ${classUi.batchState.skippedCount} dilewati, ${classUi.batchState.unprocessedCount} belum diproses`;
          } else {
            classUi.batchState.statusSummary = `Ringkasan: ${classUi.batchState.successCount} berhasil, ${classUi.batchState.failedCount} gagal, ${classUi.batchState.skippedCount} dilewati`;
          }
        } else {
          clearBatchTimer();
        }
      } catch (outerErr) {
        console.error("[BATCH REPORT OUTER ERROR]");
        clearBatchTimer();
        syncBatchStateCounts();
        updateDiag(BATCH_STAGES.ERROR, {
          errorCode: outerErr?.code || "FATAL_BATCH_ERROR",
          errorMessage: outerErr?.message || String(outerErr)
        });
        if (classUi.batchState.diagnostic) {
          classUi.batchState.diagnostic.lastFailure = {
            studentIndex: classUi.batchState.diagnostic.studentIndex,
            stage: BATCH_STAGES.ERROR,
            lastCompletedStage: classUi.batchState.diagnostic.lastCompletedStage,
            errorCode: outerErr?.code || "FATAL_BATCH_ERROR",
            errorMessage: outerErr?.message || String(outerErr),
            httpStatus: classUi.batchState.diagnostic.httpStatus,
            requestStartedAt: classUi.batchState.diagnostic.requestStartedAt,
            responseReceivedAt: classUi.batchState.diagnostic.responseReceivedAt,
            elapsedMs: classUi.batchState.diagnostic.elapsedMs
          };
        }
        classUi.batchState.statusSummary = `Terjadi kendala pada proses batch: ${outerErr?.message || "Gagal memproses batch"}`;
      } finally {
        clearBatchTimer();
        if (activeBatchControllers.get(classRoom.id) === batchAbortController) {
          activeBatchControllers.delete(classRoom.id);
        }
        classUi.batchState.isBatchGenerating = false;
        syncBatchStateCounts();
        render();
        if (actions?.requestAppRender) {
          actions.requestAppRender();
        }
      }
    }

    const searchBar = createElement("div", "search-filter-bar");
    const searchInput = document.createElement("input");
    searchInput.type = "search";
    searchInput.className = "search-input";
    searchInput.placeholder = "Cari nama atau NIS siswa...";
    searchInput.value = classUi.studentSearchQuery || "";
    searchInput.addEventListener("input", (e) => {
      classUi.studentSearchQuery = e.target.value.toLowerCase();
      renderCards();
    });
    searchBar.append(searchInput);
    container.append(searchBar);

    const listContainer = createElement("div", "class-results-students-container mt-4");
    container.append(listContainer);

    function renderCards() {
      listContainer.replaceChildren();

      const filtered = students.filter((s) => {
        if (!classUi.studentSearchQuery) return true;
        return (
          (s.name || "").toLowerCase().includes(classUi.studentSearchQuery) ||
          (s.studentNumber || "").toLowerCase().includes(classUi.studentSearchQuery)
        );
      });

      if (filtered.length === 0) {
        listContainer.append(createElement("p", "empty-copy", "Tidak ada siswa yang cocok."));
        return;
      }

      const grid = createElement("div", "results-students-grid");

      filtered.forEach((student) => {
        // Calculate student metrics
        const studentResults = (state.assessmentResults || []).filter((r) => {
          if (r.studentId !== student.id) return false;
          const sess = (state.assessmentSessions || []).find(
            (as) => as.id === r.assessmentSessionId
          );
          return sess && sess.classId === classRoom.id;
        });

        const assessmentCount = studentResults.length;
        const completedResults = studentResults.filter(
          (r) => r.numericScore !== null && r.numericScore !== undefined
        );
        const completedCount = completedResults.length;

        const growthCount = (state.growthRecords || []).filter(
          (g) => g.studentId === student.id
        ).length;

        const observationCount = (state.studentObservations || []).filter(
          (o) => o.studentId === student.id
        ).length;

        // Latest completed score by session date
        let latestScoreText = "Belum ada nilai lengkap";
        if (completedResults.length > 0) {
          const sortedCompleted = completedResults
            .map((r) => {
              const sess = (state.assessmentSessions || []).find(
                (as) => as.id === r.assessmentSessionId
              );
              return {
                result: r,
                date: sess?.date || r.recordedAt || ""
              };
            })
            .sort((a, b) => (b.date || "").localeCompare(a.date || ""));

          if (sortedCompleted.length > 0 && sortedCompleted[0].result.numericScore !== null && sortedCompleted[0].result.numericScore !== undefined) {
            latestScoreText = String(sortedCompleted[0].result.numericScore);
          }
        }

        const card = createElement("article", "results-student-card");

        const infoRow = createElement("div", "results-student-card-main");
        const avatar = createStudentAvatar(student, 46);

        const textCol = createElement("div", "results-student-card-meta");
        const nameEl = createElement("strong", "student-card-name", student.name);
        const subEl = createElement(
          "span",
          "student-card-sub",
          `NIS: ${student.studentNumber || "-"} • ${student.gender === "female" ? "Perempuan" : (student.gender === "male" ? "Laki-laki" : "-")}`
        );
        textCol.append(nameEl, subEl);

        const statsRow = createElement("div", "results-student-stats-row");
        statsRow.append(
          createElement("span", "results-stat-pill", `Asesmen selesai: ${completedCount}`),
          createElement("span", "results-stat-pill", `Pertumbuhan: ${growthCount}`),
          createElement("span", "results-stat-pill", `Observasi: ${observationCount}`),
          createElement(
            "span",
            `results-stat-pill ${latestScoreText !== "Belum ada nilai lengkap" ? "is-score-badge" : ""}`,
            `Nilai terbaru: ${latestScoreText}`
          )
        );

        const activeAcademicYearId = state.activeAcademicYearId || null;
        const activeSemesterId = state.activeSemesterId || null;
        
        const pendingKey = getPendingKey(student.id, classRoom.id, activeAcademicYearId, activeSemesterId);
        const pendingReport = pendingReports.get(pendingKey);

        const studentSavedReport = (state.studentReports || []).find(
          (r) =>
            r &&
            r.studentId === student.id &&
            r.classId === classRoom.id &&
            (r.academicYearId || null) === activeAcademicYearId &&
            (r.semesterId || null) === activeSemesterId &&
            r.draft
        );

        let reportStatusPill = null;
        if (classUi.batchState?.studentStatuses?.[student.id]) {
          const st = classUi.batchState.studentStatuses[student.id];
          const isOk = st.startsWith("Berhasil");
          const isSkip = st.startsWith("Dilewati");
          const isUnproc = st.startsWith("Belum diproses");
          const pillColor = isOk
            ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300 font-semibold"
            : isSkip
            ? "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300 font-semibold"
            : isUnproc
            ? "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300 font-medium"
            : "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300 font-semibold";
          reportStatusPill = createElement(
            "span",
            `results-stat-pill ${pillColor}`,
            st
          );
        } else if (pendingReport) {
          reportStatusPill = createElement("span", "results-stat-pill bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300 font-semibold", "Draf Belum Tersimpan");
        } else if (studentSavedReport) {
          reportStatusPill = createElement("span", "results-stat-pill bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300 font-semibold", "✨ Laporan AI Tersimpan");
        }

        if (reportStatusPill) {
          statsRow.append(reportStatusPill);
        }

        textCol.append(statsRow);

        infoRow.append(avatar, textCol);

        const actionsCol = createElement("div", "results-student-card-actions");
        const openBtn = createElement("button", "btn-tool btn-tool-primary", "Buka Rekap");
        openBtn.type = "button";
        openBtn.addEventListener("click", () => {
          openStudentReport(classRoom.id, student.id);
        });

        actionsCol.append(openBtn);
        card.append(infoRow, actionsCol);
        grid.append(card);
      });

      listContainer.append(grid);
    }

    renderCards();
  }

  function renderStudentResultsReportView(classId, studentId) {
    const classRoom = (state.classes || []).find((c) => c.id === classId);
    const student = (state.students || []).find((s) => s.id === studentId);

    if (!classRoom || !student) {
      classUi.reportStudentId = null;
      classUi.mode = "detail";
      classUi.activeTab = "reports";
      render();
      return;
    }

    let aiReportBtn = null;

    // Back Button
    const backBtn = createElement("button", "btn-back-nav mb-4");
    backBtn.type = "button";
    backBtn.append(document.createTextNode("← Kembali ke Hasil & Laporan"));
    backBtn.addEventListener("click", () => {
      navigateBackFromStudentReport();
    });
    container.append(backBtn);

    // Student Header Card
    const headerCard = createElement("header", "report-student-header-card");
    const avatar = createStudentAvatar(student, 56);
    const headerMeta = createElement("div", "report-student-header-meta");
    headerMeta.append(
      createElement("h1", "screen-title text-xl", "Rekap Hasil Siswa"),
      createElement("h2", "sub-title text-lg font-bold mt-1", student.name),
      createElement(
        "p",
        "screen-copy text-sm",
        `${classRoom.name} • NIS: ${student.studentNumber || "-"} • ${student.gender === "female" ? "Perempuan" : (student.gender === "male" ? "Laki-laki" : "-")}`
      ),
      createElement(
        "p",
        "text-subtle text-xs mt-1",
        "Pilih data asesmen, pertumbuhan, dan observasi di bawah ini menggunakan checkbox sebagai sumber penyusunan laporan."
      )
    );
    headerCard.append(avatar, headerMeta);
    container.append(headerCard);

    // Track local expanded states for assessments
    const expandedAssessmentIds = new Set();
    let isPreviewOpen = false;
    let isRcJsonOpen = false;

    const activeAcademicYearId = state.activeAcademicYearId || null;
    const activeSemesterId = state.activeSemesterId || null;

    let savedReport = (state.studentReports || []).find(
      (r) =>
        r &&
        r.studentId === student.id &&
        r.classId === classId &&
        (r.academicYearId || null) === activeAcademicYearId &&
        (r.semesterId || null) === activeSemesterId
    );

    const pendingKey = getPendingKey(student.id, classId, activeAcademicYearId, activeSemesterId);
    const pendingReport = pendingReports.get(pendingKey);

    let activeReportContext = deepClone(pendingReport 
      ? pendingReport.reportContext 
      : (savedReport ? savedReport.reportContext : null));

    let reportAiDraft = deepClone(pendingReport 
      ? pendingReport.draft 
      : (savedReport ? savedReport.draft : null));

    let reportDetails = { ...activeReportContext?.reportDetails };
    container.append(createReportDetailControls(reportDetails, (options) => {
      reportDetails = options;
      if (activeReportContext) activeReportContext.reportDetails = { ...options };
      if (reportAiDraft && activeReportContext) {
        pendingReports.set(pendingKey, { draft: deepClone(reportAiDraft), reportContext: deepClone(activeReportContext) });
        persistCurrentDraft();
      }
    }));

    let isAiDraftLoading = false;
    let isSaving = false;

    registerDirtyGuard(() => {
      const pKey = getPendingKey(student.id, classId, activeAcademicYearId, activeSemesterId);
      if (pendingReports.has(pKey)) {
        return true;
      }
      if (reportAiDraft) {
        const savedDraft = savedReport ? savedReport.draft : null;
        if (isDraftUnsaved(reportAiDraft, savedDraft)) {
          return true;
        }
      }
      return false;
    });

    async function persistCurrentDraft({ manual = false, entryToSave = null } = {}, ...saveBtns) {
      if (!actions?.saveStudentReport) return { success: false };
      
      const key = getPendingKey(student.id, classId, activeAcademicYearId, activeSemesterId);

      if (entryToSave && (pendingReports.get(key) !== entryToSave || entryToSave.attempted)) {
        return { success: false };
      }

      let entry;
      let contextToSave;
      let draftToSave;

      if (entryToSave) {
        entry = entryToSave;
        contextToSave = entryToSave.reportContext;
        draftToSave = entryToSave.draft;
      } else {
        contextToSave = deepClone(activeReportContext);
        draftToSave = deepClone(reportAiDraft);
        entry = { draft: draftToSave, reportContext: contextToSave, attempted: false };
        pendingReports.set(key, entry);
      }

      if (isSaving) {
        return { success: false, pending: true };
      }
      
      const buttons = saveBtns.filter(Boolean);
      const originalTexts = buttons.map(b => b.textContent);
      
      if (manual) {
        isSaving = true;
        buttons.forEach(b => {
          b.disabled = true;
          b.textContent = "⏳ Menyimpan...";
        });
      }

      entry.attempted = true;

      try {
        const res = await actions.saveStudentReport({
          id: savedReport?.id,
          studentId: student.id,
          classId: classId,
          academicYearId: activeAcademicYearId,
          semesterId: activeSemesterId,
          reportContext: contextToSave,
          draft: draftToSave
        });

        if (res && res.success) {
          if (pendingReports.get(key) === entry) {
            pendingReports.delete(key);
            if (res.report) {
              savedReport = deepClone(res.report);
            }
            if (manual) {
              showToast("Laporan berhasil disimpan");
            }
          }
          return res;
        } else {
          if (pendingReports.get(key) === entry) {
            showToast("Belum tersimpan — gagal menyimpan");
          }
          return { success: false, error: res?.error };
        }
      } catch (err) {
        console.error("Error saving report:", err);
        if (pendingReports.get(key) === entry) {
          showToast("Belum tersimpan — gagal menyimpan");
        }
        return { success: false, error: err };
      } finally {
        if (manual) {
          isSaving = false;
          buttons.forEach((b, i) => {
            b.disabled = false;
            b.textContent = originalTexts[i];
          });
          const latestEntry = pendingReports.get(key);
          if (latestEntry && latestEntry !== entry && !latestEntry.attempted) {
            persistCurrentDraft({ entryToSave: latestEntry });
          }
        }
      }
    }

    async function handleSaveReport(...btns) {
      await persistCurrentDraft({ manual: true }, ...btns);
    }

    // Build Data Sets
    // 1. Assessments
    const studentAssessments = (state.assessmentResults || [])
      .map((r) => {
        if (r.studentId !== student.id) return null;
        const sess = (state.assessmentSessions || []).find(
          (as) => as.id === r.assessmentSessionId
        );
        if (!sess || sess.classId !== classId) return null;
        const def = (state.assessmentDefinitions || []).find(
          (d) => d.id === (sess.definitionId || r.definitionId)
        );
        return {
          result: r,
          assessmentSession: sess,
          definition: def,
          date: sess.date || r.recordedAt || ""
        };
      })
      .filter(Boolean)
      .sort((a, b) => (b.date || "").localeCompare(a.date || ""));

    // 2. Growth Records
    const studentGrowth = (state.growthRecords || [])
      .filter((g) => g.studentId === student.id)
      .sort((a, b) => (b.date || "").localeCompare(a.date || ""));

    // 3. Observations
    const studentObservations = (state.studentObservations || [])
      .filter((o) => o.studentId === student.id)
      .sort((a, b) => (b.recordedAt || b.date || "").localeCompare(a.recordedAt || a.date || ""));

    const PURPOSE_MAP = {
      pretest: "Pretest / Asesmen Awal",
      formative: "Harian / Formatif",
      posttest: "Posttest",
      summative: "Sumatif Materi",
      midterm: "UTS / STS",
      final: "UAS / SAS"
    };

    const OBS_TYPE_MAP = {
      umum: "Umum",
      positif: "Positif",
      evaluasi: "Evaluasi",
      cedera: "Cedera / Kondisi",
      potensi: "Potensi"
    };

    // Main Sections Container
    const sectionsWrap = createElement("div", "report-sections-wrap space-y-6 mt-6");

    // ==========================================
    // SECTION 1: HASIL ASESMEN
    // ==========================================
    const assessSection = createElement("section", "report-source-section");
    const assessHeader = createElement("div", "report-section-header");
    assessHeader.append(
      createElement("h2", "report-section-title", `Hasil Asesmen (${studentAssessments.length})`),
      createElement("span", "text-subtle text-xs", "Pilih asesmen yang ingin dimasukkan ke laporan")
    );
    assessSection.append(assessHeader);

    if (studentAssessments.length === 0) {
      assessSection.append(createElement("p", "empty-copy", "Belum ada hasil asesmen."));
    } else {
      const assessList = createElement("div", "report-source-list space-y-3 mt-3");
      studentAssessments.forEach(({ result, assessmentSession: sess, definition: def }) => {
        const isChecked = (classUi.reportSelection.assessmentSessionIds || []).includes(sess.id);
        const card = createElement("article", `report-source-card ${isChecked ? "is-selected-source" : ""}`);

        // Card Top Row
        const topRow = createElement("div", "report-card-top-row");
        
        // Left Checkbox & Title (wrapped in label for large touch target)
        const leftBox = createElement("label", "report-source-card-main");
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.className = "report-source-check mt-1";
        checkbox.checked = isChecked;
        checkbox.addEventListener("change", (e) => {
          if (e.target.checked) {
            if (!classUi.reportSelection.assessmentSessionIds.includes(sess.id)) {
              classUi.reportSelection.assessmentSessionIds.push(sess.id);
            }
          } else {
            classUi.reportSelection.assessmentSessionIds = classUi.reportSelection.assessmentSessionIds.filter(
              (id) => id !== sess.id
            );
          }
          if (e.target.checked) {
            card.classList.add("is-selected-source");
          } else {
            card.classList.remove("is-selected-source");
          }
          updateSummaryAndPreview();
        });

        const titleCol = createElement("div", "report-source-meta flex-1");
        const titleText = createElement("strong", "report-card-title text-sm", sess.title || "Asesmen PJOK");
        
        const metaRow = createElement("div", "report-card-meta-row flex flex-wrap gap-2 text-xs text-subtle mt-1");
        const purposeText = PURPOSE_MAP[sess.purpose] || sess.purpose || "Asesmen";
        metaRow.append(
          createElement("span", "badge badge-neutral text-xs", purposeText),
          createElement("span", "", `📅 ${sess.date || "-"}`),
          createElement("span", "", `📚 ${Array.isArray(sess.materials) ? sess.materials.join(", ") : (sess.materials || def?.materials || "-")}`)
        );

        titleCol.append(titleText, metaRow);
        leftBox.append(checkbox, titleCol);

        // Right Score Badge & Expand Button
        const rightCol = createElement("div", "flex flex-col items-end gap-2");
        let scoreBadge;
        if (result.numericScore !== null && result.numericScore !== undefined) {
          scoreBadge = createElement("span", "badge badge-success font-bold text-xs", `Nilai ${result.numericScore} / 100`);
        } else {
          const items = sess.itemsSnapshot || [];
          const completedCount = items.filter((it) =>
            (result.itemResults || []).some((ir) => ir.itemId === it.id && ir.rubricLevel !== null && ir.rubricLevel !== undefined && !Number.isNaN(Number(ir.rubricLevel)) && Number(ir.rubricLevel) > 0)
          ).length;
          scoreBadge = createElement("span", "badge badge-warning text-xs", `${completedCount} dari ${items.length} butir selesai`);
        }

        const detailToggleBtn = createElement("button", "btn-tool text-xs", "Lihat Detail");
        detailToggleBtn.type = "button";

        rightCol.append(scoreBadge, detailToggleBtn);
        topRow.append(leftBox, rightCol);
        card.append(topRow);

        if (result.note) {
          const generalNote = createElement("p", "text-xs text-subtle mt-2 italic bg-slate-50 dark:bg-slate-800 p-2 rounded", `Catatan Asesmen: ${result.note}`);
          card.append(generalNote);
        }

        // Expandable Detail Container
        const detailContainer = createElement("div", "report-assessment-detail report-item-detail-container mt-3 pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2");
        detailContainer.style.display = expandedAssessmentIds.has(sess.id) ? "block" : "none";
        detailToggleBtn.textContent = expandedAssessmentIds.has(sess.id) ? "Tutup Detail" : "Lihat Detail";

        detailToggleBtn.addEventListener("click", () => {
          if (expandedAssessmentIds.has(sess.id)) {
            expandedAssessmentIds.delete(sess.id);
            detailContainer.style.display = "none";
            detailToggleBtn.textContent = "Lihat Detail";
          } else {
            expandedAssessmentIds.add(sess.id);
            detailContainer.style.display = "block";
            detailToggleBtn.textContent = "Tutup Detail";
          }
        });

        const items = sess.itemsSnapshot || [];
        if (items.length === 0) {
          detailContainer.append(createElement("p", "text-xs text-subtle", "Tidak ada rincian butir instrumen."));
        } else {
          items.forEach((item, itemIdx) => {
            const itemBox = createElement("div", "report-item-detail-box bg-slate-50 dark:bg-slate-800 p-3 rounded-md space-y-1 text-xs");
            const itemResult = (result.itemResults || []).find((ir) => ir.itemId === item.id);
            
            const promptRow = createElement("div", "font-medium text-slate-800 dark:text-slate-200");
            promptRow.append(
              createElement("span", "font-bold mr-1", `Pertanyaan / Instrumen (Butir ${itemIdx + 1}):`),
              document.createTextNode(item.prompt || item.title || item.question || "-")
            );
            itemBox.append(promptRow);

            const rubricScaleTotal = (item.rubricLevels || []).length || item.rubricScale || 5;
            const hasScore = itemResult?.rubricLevel !== null && itemResult?.rubricLevel !== undefined && !Number.isNaN(Number(itemResult.rubricLevel));
            
            const rubricScoreRow = createElement("div", "flex flex-col gap-1 mt-1");
            rubricScoreRow.append(
              createElement(
                "span",
                "font-semibold text-primary",
                hasScore ? `Skor Rubrik: ${itemResult.rubricLevel} / ${rubricScaleTotal}` : "Belum dinilai"
              )
            );

            if (hasScore) {
              const matchedLevel = (item.rubricLevels || []).find(
                (lvl) => Number(lvl.level) === Number(itemResult.rubricLevel)
              );
              if (matchedLevel?.desc) {
                const descP = createElement("p", "text-subtle text-xs pl-2 border-l-2 border-primary", `Deskripsi: ${matchedLevel.desc}`);
                rubricScoreRow.append(descP);
              }
            }
            itemBox.append(rubricScoreRow);

            if (itemResult?.note && itemResult.note.trim()) {
              itemBox.append(createElement("p", "text-subtle text-xs mt-1", `Catatan Guru: ${itemResult.note}`));
            }

            detailContainer.append(itemBox);
          });
        }

        card.append(detailContainer);
        assessList.append(card);
      });
      assessSection.append(assessList);
    }
    sectionsWrap.append(assessSection);

    // ==========================================
    // SECTION 2: PERTUMBUHAN
    // ==========================================
    const growthSection = createElement("section", "report-source-section");
    const growthHeader = createElement("div", "report-section-header flex items-center justify-between flex-wrap gap-2");
    const growthTitleWrap = createElement("div");
    growthTitleWrap.append(
      createElement("h2", "report-section-title", `Pertumbuhan (${studentGrowth.length})`),
      createElement("span", "text-subtle text-xs", "Pilih data fisik / antropometri yang relevan")
    );

    const selectLatestGrowthBtn = createElement("button", "btn-tool text-xs", "Gunakan TB & BB terbaru");
    selectLatestGrowthBtn.type = "button";
    selectLatestGrowthBtn.addEventListener("click", () => {
      const sortedG = [...studentGrowth].sort((a, b) => (b.date || "").localeCompare(a.date || ""));
      const latestH = sortedG.find((g) => g.heightCm !== null && g.heightCm !== undefined && g.heightCm !== "" && !isNaN(Number(g.heightCm)) && Number(g.heightCm) > 0);
      const latestW = sortedG.find((g) => g.weightKg !== null && g.weightKg !== undefined && g.weightKg !== "" && !isNaN(Number(g.weightKg)) && Number(g.weightKg) > 0);

      const selectedIds = new Set();
      if (latestH && latestH.id) selectedIds.add(latestH.id);
      if (latestW && latestW.id) selectedIds.add(latestW.id);

      if (selectedIds.size === 0) {
        showToast("Belum ada data tinggi atau berat badan yang valid.");
        return;
      }

      classUi.reportSelection.growthRecordIds = Array.from(selectedIds);
      render();
      if (actions?.requestAppRender) {
        actions.requestAppRender();
      }
    });

    growthHeader.append(growthTitleWrap, selectLatestGrowthBtn);
    growthSection.append(growthHeader);

    if (studentGrowth.length === 0) {
      growthSection.append(createElement("p", "empty-copy", "Belum ada data pertumbuhan."));
    } else {
      const growthList = createElement("div", "report-source-list space-y-2 mt-3");
      studentGrowth.forEach((g) => {
        const isChecked = (classUi.reportSelection.growthRecordIds || []).includes(g.id);
        const card = createElement("article", `report-source-card ${isChecked ? "is-selected-source" : ""}`);

        const row = createElement("div", "flex items-center justify-between gap-3");
        const leftBox = createElement("label", "report-source-card-main report-source-card-main-center");
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.className = "report-source-check";
        checkbox.checked = isChecked;
        checkbox.addEventListener("change", (e) => {
          if (e.target.checked) {
            if (!classUi.reportSelection.growthRecordIds.includes(g.id)) {
              classUi.reportSelection.growthRecordIds.push(g.id);
            }
          } else {
            classUi.reportSelection.growthRecordIds = classUi.reportSelection.growthRecordIds.filter(
              (id) => id !== g.id
            );
          }
          if (e.target.checked) {
            card.classList.add("is-selected-source");
          } else {
            card.classList.remove("is-selected-source");
          }
          updateSummaryAndPreview();
        });

        const textWrap = createElement("div", "report-source-meta");
        textWrap.append(
          createElement("strong", "text-sm", `📅 ${g.date || "-"}`),
          createElement(
            "p",
            "text-xs text-subtle mt-0.5",
            `Tinggi: ${g.heightCm ? `${g.heightCm} cm` : "-"} • Berat: ${g.weightKg ? `${g.weightKg} kg` : "-"}`
          )
        );

        leftBox.append(checkbox, textWrap);
        row.append(leftBox);
        card.append(row);

        if (g.note) {
          card.append(createElement("p", "text-xs text-subtle mt-1.5 italic", `Catatan: ${g.note}`));
        }

        growthList.append(card);
      });
      growthSection.append(growthList);

      const docPanel = createElement("details", "mt-3 bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-800 rounded-lg text-xs p-3 cursor-pointer");
      const docSummary = createElement("summary", "font-semibold text-slate-700 dark:text-slate-300 focus:outline-none", "Dasar Analisis Pertumbuhan");
      
      const docContent = createElement("div", "mt-2 space-y-2 text-subtle text-xs cursor-default");
      docContent.innerHTML = `
        <p><strong>Data yang digunakan:</strong></p>
        <ul class="list-disc pl-4 space-y-1">
          <li>Tanggal lahir</li>
          <li>Jenis kelamin</li>
          <li>Tanggal pengukuran</li>
          <li>Tinggi badan</li>
          <li>Berat badan</li>
        </ul>
        <p class="mt-2"><strong>Keterangan perhitungan:</strong></p>
        <ul class="list-disc pl-4 space-y-1">
          <li>BMI dihitung dari perbandingan berat badan dan tinggi badan kuadrat.</li>
          <li>Usia siswa dihitung secara presisi pada tanggal pengukuran (bukan usia hari ini).</li>
          <li>Tren berasal dari perbandingan hasil pengukuran terbaru dengan sebelumnya.</li>
          <li>Tahap pemantauan ini belum menentukan diagnosis atau status medis klinis apa pun.</li>
        </ul>
      `;
      docPanel.append(docSummary, docContent);
      growthSection.append(docPanel);
    }
    sectionsWrap.append(growthSection);

    // ==========================================
    // SECTION 3: SIKAP & OBSERVASI
    // ==========================================
    const obsSection = createElement("section", "report-source-section");
    const obsHeader = createElement("div", "report-section-header");
    obsHeader.append(
      createElement("h2", "report-section-title", `Sikap & Observasi (${studentObservations.length})`),
      createElement("span", "text-subtle text-xs", "Pilih catatan perilaku, kerja sama, dan catatan khusus")
    );
    obsSection.append(obsHeader);

    if (studentObservations.length === 0) {
      obsSection.append(createElement("p", "empty-copy", "Belum ada observasi siswa."));
    } else {
      const obsList = createElement("div", "report-source-list space-y-2 mt-3");
      studentObservations.forEach((o) => {
        const isChecked = (classUi.reportSelection.observationIds || []).includes(o.id);
        const card = createElement("article", `report-source-card ${isChecked ? "is-selected-source" : ""}`);

        const row = createElement("div", "flex items-start justify-between gap-3");
        const leftBox = createElement("label", "report-source-card-main");
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.className = "report-source-check mt-1";
        checkbox.checked = isChecked;
        checkbox.addEventListener("change", (e) => {
          if (e.target.checked) {
            if (!classUi.reportSelection.observationIds.includes(o.id)) {
              classUi.reportSelection.observationIds.push(o.id);
            }
          } else {
            classUi.reportSelection.observationIds = classUi.reportSelection.observationIds.filter(
              (id) => id !== o.id
            );
          }
          if (e.target.checked) {
            card.classList.add("is-selected-source");
          } else {
            card.classList.remove("is-selected-source");
          }
          updateSummaryAndPreview();
        });

        const typeLabel = OBS_TYPE_MAP[o.type] || o.type || "Observasi";
        const contentWrap = createElement("div", "report-source-meta flex-1 text-xs");
        const metaLine = createElement("div", "flex items-center gap-2 mb-1");
        metaLine.append(
          createElement("span", "badge badge-neutral text-xs", typeLabel),
          createElement("span", "text-subtle", `📅 ${o.date || (o.recordedAt ? o.recordedAt.slice(0, 10) : "-")}`)
        );
        const textP = createElement("p", "text-slate-800 dark:text-slate-200 mt-1", o.text || "-");

        contentWrap.append(metaLine, textP);
        leftBox.append(checkbox, contentWrap);
        row.append(leftBox);
        card.append(row);

        obsList.append(card);
      });
      obsSection.append(obsList);
    }
    sectionsWrap.append(obsSection);

    container.append(sectionsWrap);

    // ==========================================
    // SECTION 4: REPORT SOURCE SUMMARY & PREVIEW
    // ==========================================
    const summaryPanel = createElement("section", "report-summary-panel report-selected-summary mt-8");
    const summaryHeader = createElement("div", "report-summary-header");
    summaryHeader.append(
      createElement("h2", "sub-title font-bold text-sm", "Data Terpilih untuk Laporan"),
      createElement("span", "text-subtle text-xs", "Rekap sumber data yang telah dicentang")
    );
    summaryPanel.append(summaryHeader);

    const summaryCountP = createElement("p", "report-summary-count-text text-sm font-medium mt-2");
    summaryPanel.append(summaryCountP);

    // Scoring Conversion Controls for Single Student
    if (!classUi.singleScoringConfig) {
      classUi.singleScoringConfig = { enabled: false, minScore: 75, maxScore: 92 };
    }

    const singleScoringBox = createElement("div", "mt-4 p-3 bg-slate-50 dark:bg-slate-800/60 rounded-lg text-xs border border-slate-200 dark:border-slate-700/60");
    const singleScoreConvRow = createElement("div", "flex items-center justify-between flex-wrap gap-2");
    const singleScoreConvLbl = createElement("label", "flex items-center gap-1.5 cursor-pointer font-medium text-slate-700 dark:text-slate-300");
    const singleScoreConvChk = document.createElement("input");
    singleScoreConvChk.type = "checkbox";
    singleScoreConvChk.className = "report-source-check";
    singleScoreConvChk.checked = Boolean(classUi.singleScoringConfig.enabled);
    singleScoreConvLbl.append(singleScoreConvChk, document.createTextNode("Gunakan konversi nilai rapor"));

    const singleInputsWrap = createElement("div", "flex items-center gap-2 text-xs");
    singleInputsWrap.style.display = classUi.singleScoringConfig.enabled ? "flex" : "none";

    const singleMinLbl = createElement("span", "text-subtle", "Min:");
    const singleMinInput = document.createElement("input");
    singleMinInput.type = "number";
    singleMinInput.className = "input-text text-xs w-16 px-1.5 py-0.5";
    singleMinInput.min = "0";
    singleMinInput.max = "100";
    singleMinInput.value = classUi.singleScoringConfig.minScore ?? 75;

    const singleValidationErrorEl = createElement("p", "text-red-600 dark:text-red-400 text-xs font-semibold mt-1");
    singleValidationErrorEl.style.display = "none";

    function updateSingleValidation() {
      const val = validateScoringConfig(classUi.singleScoringConfig);
      
      const aCount = (classUi.reportSelection.assessmentSessionIds || []).length;
      const gCount = (classUi.reportSelection.growthRecordIds || []).length;
      const oCount = (classUi.reportSelection.observationIds || []).length;
      const totalCount = aCount + gCount + oCount;

      const storedApiKey = getGeminiApiKey();
      const hasApiKey = Boolean(storedApiKey);

      if (val.isValid) {
        singleValidationErrorEl.style.display = "none";
        singleValidationErrorEl.textContent = "";
        
        const canGenerate = totalCount > 0 && hasApiKey && !isAiDraftLoading;
        aiReportBtn.disabled = !canGenerate;
        if (canGenerate) {
          aiReportBtn.classList.remove("opacity-60", "cursor-not-allowed");
        } else {
          aiReportBtn.classList.add("opacity-60", "cursor-not-allowed");
        }
      } else {
        singleValidationErrorEl.style.display = "block";
        singleValidationErrorEl.textContent = "⚠️ " + val.error;
        aiReportBtn.disabled = true;
        aiReportBtn.classList.add("opacity-60", "cursor-not-allowed");
      }
    }

    singleMinInput.addEventListener("input", (e) => {
      classUi.singleScoringConfig.minScore = e.target.value;
      updateSingleValidation();
      updateSummaryAndPreview();
    });

    const singleMaxLbl = createElement("span", "text-subtle", "Maks:");
    const singleMaxInput = document.createElement("input");
    singleMaxInput.type = "number";
    singleMaxInput.className = "input-text text-xs w-16 px-1.5 py-0.5";
    singleMaxInput.min = "0";
    singleMaxInput.max = "100";
    singleMaxInput.value = classUi.singleScoringConfig.maxScore ?? 92;
    singleMaxInput.addEventListener("input", (e) => {
      classUi.singleScoringConfig.maxScore = e.target.value;
      updateSingleValidation();
      updateSummaryAndPreview();
    });

    singleScoreConvChk.addEventListener("change", (e) => {
      classUi.singleScoringConfig.enabled = e.target.checked;
      singleInputsWrap.style.display = e.target.checked ? "flex" : "none";
      updateSingleValidation();
      updateSummaryAndPreview();
    });

    singleInputsWrap.append(singleMinLbl, singleMinInput, singleMaxLbl, singleMaxInput);
    singleScoreConvRow.append(singleScoreConvLbl, singleInputsWrap);
    singleScoringBox.append(singleScoreConvRow, singleValidationErrorEl);
    summaryPanel.append(singleScoringBox);

    // Action buttons row
    const btnRow = createElement("div", "report-summary-btn-row flex flex-wrap gap-3 mt-4 items-center");
    
    const previewToggleBtn = createElement("button", "btn-tool text-xs", "Lihat Data Terpilih");
    previewToggleBtn.type = "button";

    aiReportBtn = createElement("button", "primary-action compact-action", "✨ Buat Laporan AI");
    aiReportBtn.type = "button";

    btnRow.append(previewToggleBtn, aiReportBtn);
    summaryPanel.append(btnRow);

    const aiHelperText = createElement("p", "text-subtle text-xs mt-2");
    summaryPanel.append(aiHelperText);

    let singleAiDiag = null;
    const singleAiDiagBox = createElement("div", "mt-3");
    singleAiDiagBox.style.display = "none";
    summaryPanel.append(singleAiDiagBox);

    // Preview Container
    const previewContainer = createElement("div", "report-preview-container report-preview-panel mt-4 pt-4 border-t border-slate-200 dark:border-slate-800");
    summaryPanel.append(previewContainer);

    // AI Report Draft Container
    const aiDraftContainer = createElement("section", "report-ai-draft-container");
    aiDraftContainer.style.display = "none";

    function updateSummaryAndPreview() {
      const storedApiKey = getGeminiApiKey();

      const aCount = (classUi.reportSelection.assessmentSessionIds || []).length;
      const gCount = (classUi.reportSelection.growthRecordIds || []).length;
      const oCount = (classUi.reportSelection.observationIds || []).length;
      const totalCount = aCount + gCount + oCount;

      if (totalCount > 0) {
        const parts = [];
        if (aCount > 0) parts.push(`${aCount} asesmen`);
        if (gCount > 0) parts.push(`${gCount} pengukuran pertumbuhan`);
        if (oCount > 0) parts.push(`${oCount} observasi`);
        summaryCountP.textContent = parts.join(", ") || `${aCount} asesmen, ${gCount} pengukuran pertumbuhan, ${oCount} observasi`;
        previewToggleBtn.disabled = false;
        previewToggleBtn.classList.remove("opacity-50", "cursor-not-allowed");
      } else {
        summaryCountP.textContent = "Belum ada data yang dipilih.";
        previewToggleBtn.disabled = true;
        previewToggleBtn.classList.add("opacity-50", "cursor-not-allowed");
        isPreviewOpen = false;
      }

      previewToggleBtn.textContent = isPreviewOpen ? "Tutup Preview Data Terpilih" : "Lihat Data Terpilih";
      renderPreviewContent();

      const hasApiKey = Boolean(storedApiKey && storedApiKey.trim());

      const canGenerate = totalCount > 0 && hasApiKey && !isAiDraftLoading;

      aiReportBtn.disabled = !canGenerate;
      if (canGenerate) {
        aiReportBtn.classList.remove("opacity-60", "cursor-not-allowed");
      } else {
        aiReportBtn.classList.add("opacity-60", "cursor-not-allowed");
      }

      if (isAiDraftLoading) {
        aiHelperText.textContent = "✨ AI sedang menyusun draf narasi laporan...";
        aiHelperText.className = "text-primary text-xs mt-2 font-medium";
      } else if (!hasApiKey) {
        aiHelperText.textContent = "AI belum dikonfigurasi. Atur Gemini API Key di Pengaturan → AI.";
        aiHelperText.className = "text-amber-600 dark:text-amber-400 text-xs mt-2";
      } else if (totalCount === 0) {
        aiHelperText.textContent = "Pilih minimal satu sumber data untuk membuat laporan AI.";
        aiHelperText.className = "text-subtle text-xs mt-2";
      } else {
        aiHelperText.textContent = "Siap membuat draf laporan AI berdasarkan sumber data terpilih.";
        aiHelperText.className = "text-emerald-600 dark:text-emerald-400 text-xs mt-2";
      }

      renderAiDiagnosticBanner(singleAiDiagBox, singleAiDiag);

      if (typeof updateSingleValidation === "function") {
        updateSingleValidation();
      }
    }

    function renderPreviewContent() {
      previewContainer.replaceChildren();

      const aCount = (classUi.reportSelection.assessmentSessionIds || []).length;
      const gCount = (classUi.reportSelection.growthRecordIds || []).length;
      const oCount = (classUi.reportSelection.observationIds || []).length;
      const totalCount = aCount + gCount + oCount;

      if (!isPreviewOpen || totalCount === 0) {
        previewContainer.style.display = "none";
        return;
      }

      previewContainer.style.display = "block";

      const configVal = validateScoringConfig(classUi.singleScoringConfig);
      if (!configVal.isValid) {
        const errorAlert = createElement("div", "p-4 bg-red-50 text-red-800 dark:bg-red-950/40 dark:text-red-300 rounded-lg text-xs font-semibold", `⚠️ Konfigurasi konversi nilai rapor tidak valid. Perbaiki rentang nilai untuk melihat preview data.\nDetail: ${configVal.error}`);
        previewContainer.append(errorAlert);
        return;
      }

      const previewTitle = createElement("h3", "font-bold text-xs uppercase tracking-wider text-subtle mb-3", `Preview Sumber Data Terpilih (${totalCount} item)`);
      previewContainer.append(previewTitle);

      const previewList = createElement("div", "space-y-4");

      // 1. Selected Assessments Preview
      const selectedAssessments = studentAssessments.filter(({ assessmentSession: sess }) =>
        (classUi.reportSelection.assessmentSessionIds || []).includes(sess.id)
      );
      if (selectedAssessments.length > 0) {
        const box = createElement("div", "preview-block bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg space-y-2");
        box.append(createElement("h4", "font-semibold text-xs text-primary", `Asesmen (${selectedAssessments.length}):`));
        const list = createElement("ul", "space-y-1.5 text-xs pl-2");
        selectedAssessments.forEach(({ result, assessmentSession: sess, definition: def }) => {
          const li = createElement("li", "border-b border-slate-200 dark:border-slate-700 pb-1 last:border-b-0");
          const scoreStr = result.numericScore !== null && result.numericScore !== undefined
            ? (def?.method === 'numeric' && result.numericValue !== null && result.numericValue !== undefined && (Number.isFinite(Number(def?.maxValue)) || Number.isFinite(Number(result?.maxValue)))
                ? `Nilai ${result.numericValue} / ${(Number.isFinite(Number(def?.maxValue)) && Number(def.maxValue) > 0) ? def.maxValue : result.maxValue}`
                : `Nilai ${result.numericScore} / 100`)
            : "Progres belum lengkap";
          const purpose = PURPOSE_MAP[sess.purpose] || sess.purpose || "Asesmen";
          const mat = Array.isArray(sess.materials) ? sess.materials.join(", ") : (sess.materials || def?.materials || "-");
          li.append(
            createElement("strong", "", sess.title),
            document.createTextNode(` • 📅 ${sess.date || "-"} • ${purpose} • ${scoreStr} • Materi: ${mat}`)
          );
          list.append(li);
        });
        box.append(list);
        previewList.append(box);
      }

      // 2. Selected Growth Preview
      const selectedGrowth = studentGrowth.filter((g) =>
        (classUi.reportSelection.growthRecordIds || []).includes(g.id)
      );
      if (selectedGrowth.length > 0) {
        const box = createElement("div", "preview-block bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg space-y-2");
        box.append(createElement("h4", "font-semibold text-xs text-primary", `Pertumbuhan (${selectedGrowth.length}):`));
        const list = createElement("ul", "space-y-1 text-xs pl-2");
        selectedGrowth.forEach((g) => {
          const li = createElement("li");
          li.append(
            createElement("strong", "", `📅 ${g.date || "-"}: `),
            document.createTextNode(`Tinggi ${g.heightCm || "-"} cm, Berat ${g.weightKg || "-"} kg`)
          );
          list.append(li);
        });
        box.append(list);
        previewList.append(box);
      }

      // 3. Selected Observations Preview
      const selectedObs = studentObservations.filter((o) =>
        (classUi.reportSelection.observationIds || []).includes(o.id)
      );
      if (selectedObs.length > 0) {
        const box = createElement("div", "preview-block bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg space-y-2");
        box.append(createElement("h4", "font-semibold text-xs text-primary", `Observasi & Sikap (${selectedObs.length}):`));
        const list = createElement("ul", "space-y-1.5 text-xs pl-2");
        selectedObs.forEach((o) => {
          const li = createElement("li", "border-b border-slate-200 dark:border-slate-700 pb-1 last:border-b-0");
          const typeLabel = OBS_TYPE_MAP[o.type] || o.type || "Observasi";
          const dateStr = o.date || (o.recordedAt ? o.recordedAt.slice(0, 10) : "-");
          li.append(
            createElement("strong", "", `[${typeLabel}] 📅 ${dateStr}: `),
            document.createTextNode(o.text || "-")
          );
          list.append(li);
        });
        box.append(list);
        previewList.append(box);
      }

      previewContainer.append(previewList);

      // 4. ReportContext JSON Preview Section
      let reportContext = null;
      try {
        reportContext = buildSelectedReportContext({
          student,
          classRoom,
          assessmentSelections: selectedAssessments,
          growthSelections: selectedGrowth,
          observationSelections: selectedObs,
          allGrowthRecords: state.growthRecords || [],
          reportDetails,
          scoringConfig: classUi.singleScoringConfig || null
        });
      } catch (err) {
        console.error("Error building reportContext inside renderPreviewContent:", err);
        const errBlock = createElement("div", "p-3 bg-red-100 text-red-800 rounded-lg text-xs font-semibold mb-3", `⚠️ Gagal menyusun ReportContext: ${err.message}`);
        previewContainer.append(errBlock);
        return;
      }

      const rcSection = createElement("div", "report-context-section mt-4 pt-3 border-t border-slate-200 dark:border-slate-700");
      const rcToggleBtn = createElement("button", "btn-tool text-xs flex items-center gap-1", isRcJsonOpen ? "Sembunyikan ReportContext" : "Lihat ReportContext");
      rcToggleBtn.type = "button";

      const rcJsonBox = createElement("div", "report-context-json-box mt-2 p-3 bg-slate-900 text-slate-100 rounded-lg text-xs font-mono overflow-auto max-h-96");
      rcJsonBox.style.display = isRcJsonOpen ? "block" : "none";
      
      const rcTitle = createElement("h4", "font-bold text-xs uppercase tracking-wider text-slate-400 mb-2", "Preview ReportContext");
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = JSON.stringify(reportContext, null, 2);
      pre.append(code);
      rcJsonBox.append(rcTitle, pre);

      rcToggleBtn.addEventListener("click", () => {
        isRcJsonOpen = !isRcJsonOpen;
        rcToggleBtn.textContent = isRcJsonOpen ? "Sembunyikan ReportContext" : "Lihat ReportContext";
        rcJsonBox.style.display = isRcJsonOpen ? "block" : "none";
      });

      rcSection.append(rcToggleBtn, rcJsonBox);
      previewContainer.append(rcSection);
    }

    function renderAiDraftContent() {
      aiDraftContainer.replaceChildren();

      if (isAiDraftLoading) {
        aiDraftContainer.style.display = "block";
        const loadingCard = createElement("div", "p-6 text-center space-y-3 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200 dark:border-slate-700");
        loadingCard.append(
          createElement("div", "font-bold text-primary text-sm", "✨ AI sedang menyusun draf narasi laporan..."),
          createElement("p", "text-xs text-subtle", "Menginterpretasikan capaian asesmen, data pertumbuhan fisik, dan observasi sikap siswa...")
        );
        aiDraftContainer.append(loadingCard);
        return;
      }

      if (!reportAiDraft) {
        aiDraftContainer.style.display = "none";
        return;
      }

      aiDraftContainer.style.display = "block";

      let saveReportBtnFinal = null;

      // Header
      const draftHeader = createElement("div", "report-ai-draft-header flex items-center justify-between flex-wrap gap-2");
      const leftHeader = createElement("div");
      const titleEl = createElement("h3", "sub-title font-bold text-base flex items-center gap-2");
      titleEl.append(
        document.createTextNode("Draf Narasi Laporan AI"),
        createElement("span", "report-ai-badge", "DRAFT")
      );
      leftHeader.append(
        titleEl,
        createElement("p", "text-subtle text-xs mt-0.5", "Hasil interpretasi data oleh AI. Guru dapat mengedit seluruh teks di bawah ini.")
      );
      draftHeader.append(leftHeader);

      const saveReportBtn = createElement("button", "btn-tool btn-tool-primary text-xs font-bold flex items-center gap-1.5", "💾 Simpan Laporan");
      saveReportBtn.type = "button";
      saveReportBtn.addEventListener("click", () => {
        handleSaveReport(saveReportBtn, saveReportBtnFinal);
      });
      draftHeader.append(saveReportBtn);

      aiDraftContainer.append(draftHeader);

      const sectionsList = createElement("div", "space-y-4");

      const currentSelectedAssessments = studentAssessments.filter(({ assessmentSession: sess }) =>
        (classUi.reportSelection.assessmentSessionIds || []).includes(sess.id)
      );
      const currentSelectedGrowth = studentGrowth.filter((g) =>
        (classUi.reportSelection.growthRecordIds || []).includes(g.id)
      );
      const currentSelectedObs = studentObservations.filter((o) =>
        (classUi.reportSelection.observationIds || []).includes(o.id)
      );

      let currentContext = activeReportContext || savedReport?.reportContext;
      if (!currentContext) {
        try {
          currentContext = buildSelectedReportContext({
            student,
            classRoom,
            assessmentSelections: currentSelectedAssessments,
            growthSelections: currentSelectedGrowth,
            observationSelections: currentSelectedObs,
            allGrowthRecords: state.growthRecords || [],
            reportDetails,
          scoringConfig: classUi.singleScoringConfig || null
          });
        } catch (err) {
          console.error("Error building reportContext inside renderAiDraftContent:", err);
          const errBlock = createElement("div", "p-4 bg-red-50 text-red-800 dark:bg-red-950/40 dark:text-red-300 rounded-lg text-xs font-semibold", `⚠️ Gagal menyusun data laporan: ${err.message}`);
          aiDraftContainer.append(errBlock);
          return;
        }
      }

      const {
        learning: isLearningActive = true,
        growth: isGrowthActive = true
      } = currentContext.selectedSections || {};

      // 1. Anak Saya Sudah Bisa Apa? (Kekuatan)
      if (isLearningActive) {
        const strengthsBox = createElement("div", "report-ai-draft-section space-y-2");
        const strengthsLabel = createElement("label", "block font-semibold text-xs text-slate-800 dark:text-slate-200", "1. Anak Saya Sudah Bisa Apa? (Kekuatan)");
        const strengthsTextarea = document.createElement("textarea");
        strengthsTextarea.className = "input-text text-xs w-full";
        strengthsTextarea.rows = 3;
        strengthsTextarea.value = reportAiDraft.strengths || reportAiDraft.summary || "";
        strengthsTextarea.placeholder = "Penjelasan kemampuan dan kekuatan yang sudah dikuasai anak...";
        strengthsTextarea.addEventListener("input", (e) => {
          reportAiDraft.strengths = e.target.value;
          reportAiDraft.summary = e.target.value;
          persistCurrentDraft();
        });
        strengthsBox.append(strengthsLabel, strengthsTextarea);
        sectionsList.append(strengthsBox);

        // 2. Apa yang Masih Berkembang?
        const developingBox = createElement("div", "report-ai-draft-section space-y-2");
        const developingLabel = createElement("label", "block font-semibold text-xs text-slate-800 dark:text-slate-200", "2. Apa yang Masih Berkembang?");
        const developingTextarea = document.createElement("textarea");
        developingTextarea.className = "input-text text-xs w-full";
        developingTextarea.rows = 3;
        developingTextarea.value = reportAiDraft.developing || reportAiDraft.understanding || "";
        developingTextarea.placeholder = "Penjelasan aspek gerak/pemahaman yang masih berkembang dan prioritas belajar...";
        developingTextarea.addEventListener("input", (e) => {
          reportAiDraft.developing = e.target.value;
          reportAiDraft.understanding = e.target.value;
          persistCurrentDraft();
        });
        developingBox.append(developingLabel, developingTextarea);
        sectionsList.append(developingBox);

        // 3. Apa yang Akan Dilakukan Guru Berikutnya?
        const teacherActionBox = createElement("div", "report-ai-draft-section space-y-2");
        const teacherActionLabel = createElement("label", "block font-semibold text-xs text-slate-800 dark:text-slate-200", "3. Apa yang Akan Dilakukan Guru Berikutnya? (Tindakan Guru)");
        const teacherActionTextarea = document.createElement("textarea");
        teacherActionTextarea.className = "input-text text-xs w-full";
        teacherActionTextarea.rows = 3;
        teacherActionTextarea.value = reportAiDraft.teacherAction || reportAiDraft.followUp || "";
        teacherActionTextarea.placeholder = "Rencana bimbingan dan tindakan nyata guru di sekolah...";
        teacherActionTextarea.addEventListener("input", (e) => {
          reportAiDraft.teacherAction = e.target.value;
          reportAiDraft.followUp = e.target.value;
          persistCurrentDraft();
        });
        teacherActionBox.append(teacherActionLabel, teacherActionTextarea);
        sectionsList.append(teacherActionBox);

        // 4. Apa yang Bisa Dilakukan Orang Tua?
        const parentSupportBox = createElement("div", "report-ai-draft-section space-y-2");
        const parentSupportLabel = createElement("label", "block font-semibold text-xs text-slate-800 dark:text-slate-200", "4. Apa yang Bisa Dilakukan Orang Tua? (Dukungan Orang Tua)");
        const parentSupportTextarea = document.createElement("textarea");
        parentSupportTextarea.className = "input-text text-xs w-full";
        parentSupportTextarea.rows = 3;
        parentSupportTextarea.value = reportAiDraft.parentSupport || reportAiDraft.homeActivity || "";
        parentSupportTextarea.placeholder = "Dukungan dan aktivitas menyenangkan bersama di rumah...";
        parentSupportTextarea.addEventListener("input", (e) => {
          reportAiDraft.parentSupport = e.target.value;
          reportAiDraft.homeActivity = e.target.value;
          persistCurrentDraft();
        });
        parentSupportBox.append(parentSupportLabel, parentSupportTextarea);
        sectionsList.append(parentSupportBox);
      }

      // 5. Pertumbuhan Fisik
      if (isGrowthActive) {
        const growthBox = createElement("div", "report-ai-draft-section space-y-2");
        const growthLabel = createElement("label", "block font-semibold text-xs text-slate-800 dark:text-slate-200", "5. Pertumbuhan Fisik");
        const growthTextarea = document.createElement("textarea");
        growthTextarea.className = "input-text text-xs w-full";
        growthTextarea.rows = 3;
        growthTextarea.value = reportAiDraft.growth || "";
        growthTextarea.placeholder = "Deskripsi pertumbuhan fisik siswa dan rujukan WHO...";
        growthTextarea.addEventListener("input", (e) => {
          reportAiDraft.growth = e.target.value;
          persistCurrentDraft();
        });

        const nutritionLabel = createElement("label", "block font-semibold text-xs text-slate-800 dark:text-slate-200 mt-2", "Kebiasaan Sehat yang Bisa Dibangun");
        const nutritionTextarea = document.createElement("textarea");
        nutritionTextarea.className = "input-text text-xs w-full";
        nutritionTextarea.rows = 2;
        nutritionTextarea.value = reportAiDraft.nutritionAdvice || "";
        nutritionTextarea.placeholder = "Aktivitas rutin, pola makan, atau kebiasaan sehat yang realistis untuk keluarga...";
        nutritionTextarea.addEventListener("input", (e) => {
          reportAiDraft.nutritionAdvice = e.target.value;
          persistCurrentDraft();
        });

        growthBox.append(growthLabel, growthTextarea, nutritionLabel, nutritionTextarea);
        sectionsList.append(growthBox);
      }

      // 6. Catatan Guru (Opsional)
      const teacherNoteBox = createElement("div", "report-ai-draft-section space-y-2");
      const teacherNoteLabel = createElement("label", "block font-semibold text-xs text-slate-800 dark:text-slate-200", "6. Catatan Guru (Opsional)");
      const teacherNoteTextarea = document.createElement("textarea");
      teacherNoteTextarea.className = "input-text text-xs w-full";
      teacherNoteTextarea.rows = 3;
      teacherNoteTextarea.value = reportAiDraft.teacherNote || reportAiDraft.attitude || "";
      teacherNoteTextarea.placeholder = "Catatan profesional dari guru PJOK untuk orang tua (dapat dikosongkan jika tidak diperlukan)...";
      teacherNoteTextarea.addEventListener("input", (e) => {
        reportAiDraft.teacherNote = e.target.value;
        reportAiDraft.attitude = e.target.value;
        persistCurrentDraft();
      });
      teacherNoteBox.append(teacherNoteLabel, teacherNoteTextarea);
      sectionsList.append(teacherNoteBox);

      // Final Action Bar for 1-Page A4 Preview
      const finalActionPanel = createElement("div", "mt-6 pt-4 border-t border-slate-200 dark:border-slate-700 flex flex-wrap items-center justify-between gap-3 bg-slate-50 dark:bg-slate-800/60 p-4 rounded-xl");
      const finalNote = createElement("p", "text-xs text-subtle flex-1", "💡 Setelah memeriksa dan mengedit narasi di atas, klik 'Lihat Laporan Akhir' untuk membuka pratinjau dokumen 1 lembar A4 dan mengunduh PDF.");
      
      saveReportBtnFinal = createElement("button", "btn-tool btn-tool-primary flex items-center gap-2 text-sm font-bold", "💾 Simpan Laporan");
      saveReportBtnFinal.type = "button";
      saveReportBtnFinal.addEventListener("click", () => {
        handleSaveReport(saveReportBtn, saveReportBtnFinal);
      });

      const openFinalReportBtn = createElement("button", "primary-action flex items-center gap-2 text-sm font-bold");
      openFinalReportBtn.type = "button";
      openFinalReportBtn.append(ICONS.book(16), document.createTextNode("Lihat Laporan Akhir"));

      openFinalReportBtn.addEventListener("click", () => {
        openFinalReportPreviewModal();
      });

      finalActionPanel.append(finalNote, saveReportBtnFinal, openFinalReportBtn);
      sectionsList.append(finalActionPanel);

      aiDraftContainer.append(sectionsList);
    }

    function openFinalReportPreviewModal() {
      const currentSelectedAssessments = studentAssessments.filter(({ assessmentSession: sess }) =>
        (classUi.reportSelection.assessmentSessionIds || []).includes(sess.id)
      );
      const currentSelectedGrowth = studentGrowth.filter((g) =>
        (classUi.reportSelection.growthRecordIds || []).includes(g.id)
      );
      const currentSelectedObs = studentObservations.filter((o) =>
        (classUi.reportSelection.observationIds || []).includes(o.id)
      );

      const currentContext = activeReportContext || savedReport?.reportContext || buildSelectedReportContext({
        student,
        classRoom,
        assessmentSelections: currentSelectedAssessments,
        growthSelections: currentSelectedGrowth,
        observationSelections: currentSelectedObs,
        allGrowthRecords: state.growthRecords || [],
        reportDetails,
          scoringConfig: classUi.singleScoringConfig || null
      });

      const a4Paper = createFinalReportPage({
        student,
        classRoom,
        draft: reportAiDraft,
        reportContext: currentContext,
        school: (state.schools || [])[0] || null
      });
      a4Paper.id = "a4-report-preview-document";

      const modalBackdrop = createElement("div", "final-report-modal-backdrop");
      const modalCard = createElement("div", "final-report-modal-card");

      // Modal Header Toolbar
      const modalToolbar = createElement("div", "modal-header-row mb-3 border-b pb-3 flex items-center justify-between gap-3");
      const toolbarLeft = createElement("div", "flex items-center gap-2");
      toolbarLeft.append(
        createElement("h2", "modal-title text-base font-bold", "Preview Laporan Final (1 Halaman A4)"),
        createElement("span", "report-ai-badge text-xs", "SIAP CETAK")
      );

      const toolbarRight = createElement("div", "flex items-center gap-2");
      
      const downloadPdfBtn = createElement("button", "primary-action compact-action font-bold text-xs flex items-center gap-1.5");
      downloadPdfBtn.type = "button";
      downloadPdfBtn.append(document.createTextNode("📥 Unduh PDF"));

      const closeBtn = createElement("button", "modal-close-btn text-base", "✕");
      closeBtn.type = "button";

      toolbarRight.append(downloadPdfBtn, closeBtn);
      modalToolbar.append(toolbarLeft, toolbarRight);
      modalCard.append(modalToolbar);

      // A4 Preview Viewport & Scaler for Mobile Responsiveness
      const previewViewport = createElement("div", "a4-preview-viewport");
      const previewScaler = createElement("div", "a4-preview-scaler");
      previewScaler.id = "a4-preview-scaler";

      previewScaler.append(a4Paper);
      previewViewport.append(previewScaler);
      modalCard.append(previewViewport);
      modalBackdrop.append(modalCard);
      document.body.append(modalBackdrop);

      let isExportingPdf = false;

      function updatePreviewScale() {
        if (!a4Paper || !previewViewport || !previewScaler || isExportingPdf) return;
        const availableWidth = previewViewport.clientWidth;
        const paperWidth = a4Paper.offsetWidth || 794;
        const paperHeight = a4Paper.offsetHeight || 1123;

        if (availableWidth > 0 && availableWidth < paperWidth) {
          const scale = availableWidth / paperWidth;
          previewScaler.style.transform = `scale(${scale})`;
          previewScaler.style.transformOrigin = "top center";
          previewScaler.style.width = `${paperWidth}px`;
          previewScaler.style.height = `${paperHeight}px`;
          previewViewport.style.height = `${Math.ceil(paperHeight * scale + 8)}px`;
        } else {
          previewScaler.style.transform = "none";
          previewScaler.style.width = "auto";
          previewScaler.style.height = "auto";
          previewViewport.style.height = "auto";
        }
      }

      // Verify whether content exceeds the actual A4 element height and apply compact mode if needed
      requestAnimationFrame(() => {
        a4Paper.classList.remove("a4-compact");
        if (reportExceedsA4(a4Paper)) a4Paper.classList.add("a4-compact");

        // 5. scale visually for mobile viewport
        updatePreviewScale();
      });

      const onResize = () => {
        requestAnimationFrame(updatePreviewScale);
      };
      window.addEventListener("resize", onResize);

      const closeModal = () => {
        window.removeEventListener("resize", onResize);
        modalBackdrop.remove();
      };

      closeBtn.addEventListener("click", closeModal);
      modalBackdrop.addEventListener("click", (e) => {
        if (e.target === modalBackdrop) {
          closeModal();
        }
      });

      // Download PDF Handler
      downloadPdfBtn.addEventListener("click", async () => {
        const cleanStudentName = (student?.name || "Siswa").replace(/[^a-zA-Z0-9]/g, "_");
        const formattedDateKey = new Date().toISOString().slice(0, 10);
        const pdfFilename = `Laporan_PJOK_${cleanStudentName}_${formattedDateKey}.pdf`;

        if (!window.html2pdf) {
          showReportPdfFailure(student?.name, "Persiapan mesin PDF", new Error("Mesin PDF belum tersedia. Muat ulang aplikasi lalu coba lagi."));
          return;
        }

        downloadPdfBtn.disabled = true;
        downloadPdfBtn.textContent = "⏳ Memproses PDF...";

        isExportingPdf = true;
        const prevTransform = previewScaler.style.transform;
        const prevViewportHeight = previewViewport.style.height;
        const prevScalerWidth = previewScaler.style.width;
        const prevScalerHeight = previewScaler.style.height;

        // Reset visual transform during PDF export so html2pdf renders unscaled 210mm A4
        previewScaler.style.transform = "none";
        previewScaler.style.width = "auto";
        previewScaler.style.height = "auto";
        previewViewport.style.height = "auto";

        const opt = {
          margin: 0,
          filename: pdfFilename,
          image: {
            type: "jpeg",
            quality: 0.98
          },
          html2canvas: {
            scale: 2,
            useCORS: true,
            logging: false,
            backgroundColor: "#ffffff"
          },
          jsPDF: {
            unit: "mm",
            format: "a4",
            orientation: "portrait"
          },
          pagebreak: {
            mode: ["avoid-all", "css", "legacy"]
          }
        };

        let exportStage = "Menyiapkan laporan";
        try {
          const pdf = await appendReportToPdf({ page: a4Paper, options: opt, studentName: student?.name });
          exportStage = "Menyimpan PDF";
          await pdf.save(pdfFilename, { returnPromise: true });
        } catch (pdfErr) {
          console.error("[PDF GENERATION ERROR]", pdfErr);
          showReportPdfFailure(student?.name, exportStage, pdfErr);
        } finally {
          downloadPdfBtn.disabled = false;
          downloadPdfBtn.textContent = "📥 Unduh PDF";
          isExportingPdf = false;
          previewScaler.style.transform = prevTransform;
          previewScaler.style.width = prevScalerWidth;
          previewScaler.style.height = prevScalerHeight;
          previewViewport.style.height = prevViewportHeight;
          updatePreviewScale();
        }
      });
    }

    aiReportBtn.addEventListener("click", async () => {
      const currentApiKey = getGeminiApiKey();

      if (!currentApiKey) {
        updateSummaryAndPreview();
        return;
      }

      const selectedAssessments = studentAssessments.filter(({ assessmentSession: sess }) =>
        (classUi.reportSelection.assessmentSessionIds || []).includes(sess.id)
      );
      const selectedGrowth = studentGrowth.filter((g) =>
        (classUi.reportSelection.growthRecordIds || []).includes(g.id)
      );
      const selectedObs = studentObservations.filter((o) =>
        (classUi.reportSelection.observationIds || []).includes(o.id)
      );

      if (selectedAssessments.length + selectedGrowth.length + selectedObs.length === 0) {
        void showInfoModal({
          title: "Sumber Data Kosong",
          message: "Pilih minimal satu sumber data (asesmen, pertumbuhan, atau observasi).",
          buttonText: "Mengerti",
          tone: "warning"
        });
        return;
      }

      let frozenScoringConfig = { enabled: false };
      if (classUi.singleScoringConfig && classUi.singleScoringConfig.enabled) {
        const minStr = String(classUi.singleScoringConfig.minScore ?? "").trim();
        const maxStr = String(classUi.singleScoringConfig.maxScore ?? "").trim();
        if (!minStr || !maxStr) {
          void showInfoModal({
            title: "Rentang Konversi Diperlukan",
            message: "Rentang konversi tidak boleh kosong. Masukkan nilai minimum dan maksimum.",
            buttonText: "Mengerti",
            tone: "warning"
          });
          return;
        }
        const minNum = Number(minStr);
        const maxNum = Number(maxStr);
        if (!Number.isFinite(minNum) || !Number.isFinite(maxNum) || minNum < 0 || maxNum > 100 || minNum >= maxNum) {
          void showInfoModal({
            title: "Rentang Konversi Tidak Valid",
            message: "Rentang konversi tidak valid (0 ≤ minimum < maksimum ≤ 100).",
            buttonText: "Mengerti",
            tone: "warning"
          });
          return;
        }
        frozenScoringConfig = { enabled: true, minScore: minNum, maxScore: maxNum };
      }

      const reportContext = buildSelectedReportContext({
        student,
        classRoom,
        assessmentSelections: selectedAssessments,
        growthSelections: selectedGrowth,
        observationSelections: selectedObs,
        allGrowthRecords: state.growthRecords || [],
        reportDetails,
        scoringConfig: frozenScoringConfig
      });

      singleAiDiag = null;
      isAiDraftLoading = true;
      aiReportBtn.disabled = true;
      aiReportBtn.textContent = "✨ Menyusun Laporan AI...";
      updateSummaryAndPreview();
      renderAiDraftContent();

      let singleReqStartedAt = null;
      let singleResponseReceivedAt = null;
      let singleLastStage = BATCH_STAGES.CONTEXT_READY;
      let singleFailureStage = BATCH_STAGES.CONTEXT_READY;
      let singleMeta = {};
      let singleRetryTimer = null;

      function clearSingleRetryTimer() {
        if (singleRetryTimer) {
          clearInterval(singleRetryTimer);
          singleRetryTimer = null;
        }
      }

      try {
        const draft = await generateStudentReportWithAI({
          signal: workspaceSignal,
          apiKey: currentApiKey,
          reportContext,
          retryOptions: actions?.aiRetryOptions,
          queueScope: "single-report",
          queueOptions: actions?.aiQueueOptions,
          discoveryOptions: actions?.aiDiscoveryOptions,
          onDiagnosticStage: (stageName, meta = {}) => {
            singleLastStage = singleFailureStage;
            singleFailureStage = stageName;
            singleMeta = { ...singleMeta, ...meta };
            if (stageName === "MODEL_DISCOVERY") {
              clearSingleRetryTimer();
              aiHelperText.textContent = "⏳ Memeriksa daftar dan kompatibilitas model Gemini...";
              aiHelperText.className = "text-blue-700 dark:text-blue-300 text-xs mt-2 font-medium";
            } else if (stageName === "RATE_LIMIT_COOLDOWN_WAITING") {
              clearSingleRetryTimer();
              const targetEndMs = meta?.cooldownUntilMs || (Date.now() + (meta?.cooldownWaitMs || 0));
              const updateCooldownHelper = () => {
                const remainingSec = Math.max(0, Math.ceil((targetEndMs - Date.now()) / 1000));
                aiHelperText.textContent = `⏳ Masa jeda batas permintaan AI (Retry-After) aktif: menunggu ${remainingSec} detik...`;
                aiHelperText.className = "text-amber-700 dark:text-amber-300 text-xs mt-2 font-medium";
              };
              updateCooldownHelper();
              singleRetryTimer = setInterval(updateCooldownHelper, 1000);
            } else if (stageName === "QUEUE_WAITING") {
              clearSingleRetryTimer();
              const posText = meta?.queuePosition && meta?.queueLength
                ? ` (posisi ${meta.queuePosition} dari ${meta.queueLength})`
                : "";
              aiHelperText.textContent = `⏳ Menunggu giliran antrean AI${posText}...`;
              aiHelperText.className = "text-blue-700 dark:text-blue-300 text-xs mt-2 font-medium";
            } else if (stageName === "QUEUE_PACING_WAITING") {
              clearSingleRetryTimer();
              const targetEndMs = new Date(meta?.pacingStartedAt || Date.now()).getTime() + (meta?.pacingWaitMs || 0);
              const updatePacingHelper = () => {
                const remainingSec = Math.max(0, Math.ceil((targetEndMs - Date.now()) / 1000));
                aiHelperText.textContent = `⏳ Menunggu antrean AI dalam ${remainingSec} detik.`;
                aiHelperText.className = "text-blue-700 dark:text-blue-300 text-xs mt-2 font-medium";
              };
              updatePacingHelper();
              singleRetryTimer = setInterval(updatePacingHelper, 1000);
            } else if (stageName === "API_REQUEST_START") {
              clearSingleRetryTimer();
              singleReqStartedAt = new Date().toISOString();
              if (meta?.attempt > 1) {
                aiHelperText.textContent = `✨ Mencoba ulang menyusun laporan AI (percobaan ${meta.attempt} dari ${meta.maxAttempts || 4})...`;
                aiHelperText.className = "text-primary text-xs mt-2 font-medium";
              } else {
                aiHelperText.textContent = "✨ AI sedang menyusun draf narasi laporan...";
                aiHelperText.className = "text-primary text-xs mt-2 font-medium";
              }
            } else if (stageName === "API_RETRY_WAITING") {
              clearSingleRetryTimer();
              const targetEndMs = new Date(meta?.retryStartedAt || Date.now()).getTime() + (meta?.waitMs || 0);
              const reasonText = meta?.reasonText || getRetryReasonText(meta?.httpStatus);
              const retryAttempt = meta?.retryAttempt || 1;
              const maxRetries = meta?.maxRetries || 3;
              const updateRetryHelper = () => {
                const remainingSec = Math.max(0, Math.ceil((targetEndMs - Date.now()) / 1000));
                aiHelperText.textContent = `⏳ ${reasonText} Percobaan ulang ${retryAttempt} dari ${maxRetries} dalam ${remainingSec} detik.`;
                aiHelperText.className = "text-amber-700 dark:text-amber-300 text-xs mt-2 font-medium";
              };
              updateRetryHelper();
              singleRetryTimer = setInterval(updateRetryHelper, 1000);
            } else if (stageName === "API_RESPONSE_RECEIVED") {
              clearSingleRetryTimer();
              singleResponseReceivedAt = new Date().toISOString();
            }
          }
        });
        clearSingleRetryTimer();
        reportAiDraft = draft;
        activeReportContext = reportContext;

        const key = getPendingKey(student.id, classRoom.id, state.activeAcademicYearId || null, state.activeSemesterId || null);
        if (workspaceSignal?.aborted) return;
        pendingReports.set(key, { draft, reportContext });

        let saveResult = { success: false, error: new Error("saveStudentReport is not defined") };
        if (actions?.saveStudentReport) {
          saveResult = await actions.saveStudentReport({
            studentId: student.id,
            classId: classRoom.id,
            academicYearId: state.activeAcademicYearId || null,
            semesterId: state.activeSemesterId || null,
            reportContext,
            draft,
            aiMetadata: draft?._aiMetadata || {
              model: singleMeta.actualModel || singleMeta.apiModel || DEFAULT_GEMINI_MODEL,
              requestedModel: singleMeta.requestedModel || DEFAULT_GEMINI_MODEL,
              selectionMode: singleMeta.modelSelectionMode || "auto",
              modelSwitchReason: singleMeta.modelSwitchReason || null,
              apiEndpoint: singleMeta.apiEndpoint || null
            }
          });
        }
        if (saveResult && saveResult.success) {
          pendingReports.delete(key);
        } else {
          console.error("[SINGLE STUDENT REPORT SAVE FAILED]", saveResult?.error);
          singleAiDiag = buildAiDiagnosticSnapshot({
            feature: "Laporan Individual AI",
            stage: BATCH_STAGES.REPORT_SAVING,
            lastCompletedStage: BATCH_STAGES.RESPONSE_PARSING,
            failureStage: BATCH_STAGES.REPORT_SAVING,
            studentIndex: 1,
            totalStudents: 1,
            assessmentCount: selectedAssessments.length,
            growthCount: selectedGrowth.length,
            observationCount: selectedObs.length,
            error: Object.assign(
              new Error(saveResult?.error?.message || "Gagal menyimpan laporan ke penyimpanan lokal."),
              { code: "SAVE_ERROR" }
            ),
            requestStartedAt: singleReqStartedAt,
            responseReceivedAt: singleResponseReceivedAt,
            elapsedMs: singleMeta.elapsedMs ?? null,
            requestBytes: singleMeta.requestBytes ?? null,
            requestChars: singleMeta.requestChars ?? null,
            queueStatus: singleMeta.queueStatus ?? null,
            pacingMs: singleMeta.pacingMs ?? null,
            pacingWaitMs: singleMeta.pacingWaitMs ?? null,
            requestedModel: singleMeta.requestedModel ?? null,
            actualModel: singleMeta.actualModel ?? singleMeta.apiModel ?? null,
            modelSelectionMode: singleMeta.modelSelectionMode ?? null,
            modelSwitchReason: singleMeta.modelSwitchReason ?? null,
            apiModel: singleMeta.actualModel || singleMeta.apiModel || DEFAULT_GEMINI_MODEL,
            apiEndpoint: singleMeta.apiEndpoint || `v1beta/models/${DEFAULT_GEMINI_MODEL}:generateContent`
          });
          void showInfoModal({
            title: "Gagal Menyimpan Laporan",
            message: "Draf AI berhasil dibuat tetapi gagal disimpan ke penyimpanan lokal. Draf masih tampil di layar.",
            buttonText: "Mengerti",
            tone: "warning"
          });
        }
      } catch (err) {
        clearSingleRetryTimer();
        if (workspaceSignal?.aborted) return;
        console.error("[AI REPORT GENERATION ERROR]", err);
        singleAiDiag = buildAiDiagnosticSnapshot({
          feature: "Laporan Individual AI",
          stage: singleFailureStage,
          lastCompletedStage: singleLastStage,
          failureStage: singleFailureStage,
          studentIndex: 1,
          totalStudents: 1,
          assessmentCount: selectedAssessments.length,
          growthCount: selectedGrowth.length,
          observationCount: selectedObs.length,
          error: err,
          requestStartedAt: singleReqStartedAt,
          responseReceivedAt: singleResponseReceivedAt,
          elapsedMs: err?.totalElapsedMs ?? err?.elapsedMs ?? singleMeta.elapsedMs ?? null,
          requestBytes: singleMeta.requestBytes ?? null,
          requestChars: singleMeta.requestChars ?? null,
          queueStatus: singleMeta.queueStatus ?? err?.queueStatus ?? null,
          pacingMs: singleMeta.pacingMs ?? err?.pacingMs ?? null,
          pacingWaitMs: singleMeta.pacingWaitMs ?? null,
          requestedModel: singleMeta.requestedModel ?? err?.requestedModel ?? null,
          actualModel: err?.actualModel ?? singleMeta.actualModel ?? singleMeta.apiModel ?? null,
          modelSelectionMode: singleMeta.modelSelectionMode ?? err?.modelSelectionMode ?? null,
          modelSwitchReason: err?.modelSwitchReason ?? singleMeta.modelSwitchReason ?? null
        });
        const friendlyMsg = getFriendlyErrorMessage(
          singleAiDiag.errorCode,
          singleAiDiag.errorMessage,
          singleAiDiag.httpStatus,
          singleAiDiag.googleStatus,
          singleAiDiag.googleMessage,
          {
            retryAfterSeconds: singleAiDiag.retryAfterSeconds ?? null,
            isQuotaExhausted: Boolean(singleAiDiag.isQuotaExhausted),
            rateLimitCategory: singleAiDiag.rateLimitCategory || null
          }
        );
        if (err?.isApiKeyError || err?.code === "AUTH_ERROR") {
          void showInfoModal({
            title: "API Key AI Tidak Valid",
            message: friendlyMsg,
            buttonText: "Mengerti",
            tone: "danger"
          });
        } else {
          void showInfoModal({
            title: "Pembuatan Laporan AI Gagal",
            message: `${friendlyMsg}\n\nGunakan tombol "Salin Diagnostik AI" pada panel ringkasan untuk analisis teknis.`,
            buttonText: "Mengerti",
            tone: "warning"
          });
        }
      } finally {
        clearSingleRetryTimer();
        isAiDraftLoading = false;
        aiReportBtn.textContent = "✨ Buat Laporan AI";
        updateSummaryAndPreview();
        renderAiDraftContent();
      }
    });

    previewToggleBtn.addEventListener("click", () => {
      const aCount = (classUi.reportSelection.assessmentSessionIds || []).length;
      const gCount = (classUi.reportSelection.growthRecordIds || []).length;
      const oCount = (classUi.reportSelection.observationIds || []).length;
      if (aCount + gCount + oCount === 0) return;
      isPreviewOpen = !isPreviewOpen;
      updateSummaryAndPreview();
    });

    updateSummaryAndPreview();
    renderAiDraftContent();
    container.append(summaryPanel, aiDraftContainer);
  }

  function renderAddClassModal() {
    const backdrop = createElement("div", "modal-backdrop");
    const modal = createElement("div", "modal-card class-settings-modal");

    const header = createElement("div", "modal-header-row");
    header.append(createElement("h2", "modal-title", "Tambah Kelas Baru"));
    const closeBtn = createElement("button", "modal-close-btn", "✕");
    closeBtn.type = "button";
    closeBtn.addEventListener("click", () => {
      showAddClassModal = false;
      render();
    });
    header.append(closeBtn);
    modal.append(header);

    const errorBanner = createElement("div", "form-error-banner hidden");
    modal.append(errorBanner);

    function showError(msg) {
      errorBanner.textContent = `⚠️ ${msg}`;
      errorBanner.classList.remove("hidden");
    }

    const form = createElement("form", "master-form");

    const gradeOptions = [
      { value: "1", label: "Tingkat 1 (Kelas 1)" },
      { value: "2", label: "Tingkat 2 (Kelas 2)" },
      { value: "3", label: "Tingkat 3 (Kelas 3)" },
      { value: "4", label: "Tingkat 4 (Kelas 4)" },
      { value: "5", label: "Tingkat 5 (Kelas 5)" },
      { value: "6", label: "Tingkat 6 (Kelas 6)" }
    ];

    const academicYears = state.academicYears || [];
    const activeYear = academicYears.find((y) => y.isActive) || academicYears[0];
    const defaultAcademicYearName = activeYear ? activeYear.name : "2026/2027";

    form.append(
      createField({ label: "Nama Kelas (misal: Kelas 5A)", name: "name", required: true }),
      createSelectField({
        label: "Tingkat Kelas (1–6)",
        name: "grade",
        value: "1",
        options: gradeOptions
      }),
      createField({ label: "Nama Wali Kelas", name: "homeroomTeacher" }),
      academicYears.length > 0
        ? createSelectField({
            label: "Tahun Ajaran",
            name: "academicYearId",
            value: activeYear?.id || "",
            options: academicYears.map((y) => ({ value: y.id, label: y.name }))
          })
        : createField({
            label: "Tahun Ajaran",
            name: "academicYear",
            value: defaultAcademicYearName
          })
    );

    const btnRow = createElement("div", "modal-btn-row");
    const cancelBtn = createElement("button", "btn-tool", "Batal");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => {
      showAddClassModal = false;
      render();
    });

    const submitBtn = createElement("button", "primary-action", "Simpan Kelas");
    submitBtn.type = "submit";
    btnRow.append(cancelBtn, submitBtn);
    form.append(btnRow);

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const payload = formToObject(form);
      const name = String(payload.name || "").trim();
      const gradeStr = String(payload.grade || payload.gradeLevel || "").trim();
      const gradeNum = parseInt(gradeStr, 10);

      if (!name) {
        showError("Nama kelas tidak boleh kosong.");
        return;
      }
      if (isNaN(gradeNum) || gradeNum < 1 || gradeNum > 6) {
        showError("Tingkat kelas harus berada pada rentang 1–6.");
        return;
      }

      const selectedYear = academicYears.find((y) => y.id === payload.academicYearId);
      const academicYearName = selectedYear ? selectedYear.name : (payload.academicYear || defaultAcademicYearName);

      const createPayload = {
        name,
        grade: String(gradeNum),
        gradeLevel: String(gradeNum),
        homeroomTeacher: String(payload.homeroomTeacher || "").trim(),
        academicYear: academicYearName,
        academicYearId: payload.academicYearId || (activeYear?.id || ""),
        status: "active"
      };

      if (actions?.createClass) {
        let result = actions.createClass(createPayload);
        if (result?.then) result = await result;
        if (!result || result.success === false) {
          showError(result?.error?.message || "Gagal menyimpan kelas.");
          return;
        }
      }
      showAddClassModal = false;
      render();
    });

    modal.append(form);
    backdrop.append(modal);
    return backdrop;
  }

  function renderClassSettingsModal(classRoom) {
    const backdrop = createElement("div", "modal-backdrop");
    const modal = createElement("div", "modal-card class-settings-modal");

    const header = createElement("div", "modal-header-row");
    header.append(createElement("h2", "modal-title", "Pengaturan Kelas"));
    const closeBtn = createElement("button", "modal-close-btn", "✕");
    closeBtn.type = "button";
    closeBtn.addEventListener("click", () => {
      showClassSettingsModal = false;
      render();
    });
    header.append(closeBtn);
    modal.append(header);

    const errorBanner = createElement("div", "form-error-banner hidden");
    modal.append(errorBanner);

    function showError(msg) {
      errorBanner.textContent = `⚠️ ${msg}`;
      errorBanner.classList.remove("hidden");
    }

    const form = createElement("form", "master-form class-settings-form");

    const gradeOptions = [
      { value: "1", label: "Tingkat 1 (Kelas 1)" },
      { value: "2", label: "Tingkat 2 (Kelas 2)" },
      { value: "3", label: "Tingkat 3 (Kelas 3)" },
      { value: "4", label: "Tingkat 4 (Kelas 4)" },
      { value: "5", label: "Tingkat 5 (Kelas 5)" },
      { value: "6", label: "Tingkat 6 (Kelas 6)" }
    ];

    const currentGrade = String(classRoom.grade || classRoom.gradeLevel || "1").trim();
    const academicYears = state.academicYears || [];
    const activeYear = academicYears.find((y) => y.isActive) || academicYears[0];
    const currentAcademicYear =
      classRoom.academicYear ||
      (academicYears.find((y) => y.id === classRoom.academicYearId)?.name) ||
      activeYear?.name ||
      "";

    form.append(
      createField({
        label: "Nama Kelas",
        name: "name",
        value: classRoom.name || "",
        required: true
      }),
      createSelectField({
        label: "Tingkat Kelas (1–6)",
        name: "grade",
        value: currentGrade,
        options: gradeOptions
      }),
      createField({
        label: "Nama Wali Kelas",
        name: "homeroomTeacher",
        value: classRoom.homeroomTeacher || ""
      }),
      academicYears.length > 0
        ? createSelectField({
            label: "Tahun Ajaran",
            name: "academicYearId",
            value: classRoom.academicYearId || activeYear?.id || "",
            options: academicYears.map((y) => ({ value: y.id, label: y.name }))
          })
        : createField({
            label: "Tahun Ajaran",
            name: "academicYear",
            value: currentAcademicYear
          })
    );

    const btnRow = createElement("div", "modal-btn-row");
    const cancelBtn = createElement("button", "btn-tool", "Batal");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => {
      showClassSettingsModal = false;
      render();
    });

    const submitBtn = createElement("button", "primary-action", "Simpan Perubahan");
    submitBtn.type = "submit";
    btnRow.append(cancelBtn, submitBtn);
    form.append(btnRow);

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const payload = formToObject(form);
      const name = String(payload.name || "").trim();
      const gradeStr = String(payload.grade || payload.gradeLevel || "").trim();
      const gradeNum = parseInt(gradeStr, 10);

      if (!name) {
        showError("Nama kelas tidak boleh kosong.");
        return;
      }
      if (isNaN(gradeNum) || gradeNum < 1 || gradeNum > 6) {
        showError("Tingkat kelas harus berada pada rentang 1–6.");
        return;
      }

      const [patch, expected] = recordEdit(classRoom, {
        name,
        grade: String(gradeNum),
        homeroomTeacher: String(payload.homeroomTeacher || "").trim()
      }, { name: (classRoom.name || "").trim(), grade: currentGrade, homeroomTeacher: (classRoom.homeroomTeacher || "").trim() });
      if ("grade" in patch) expected.gradeLevel = classRoom.gradeLevel;
      const displayedYearId = classRoom.academicYearId || activeYear?.id || "";
      if (payload.academicYearId !== undefined && payload.academicYearId !== displayedYearId) {
        patch.academicYearId = payload.academicYearId;
        patch.academicYear = academicYears.find((y) => y.id === payload.academicYearId)?.name || "";
        expected.academicYearId = classRoom.academicYearId;
        expected.academicYear = classRoom.academicYear;
      } else if (payload.academicYear !== undefined && payload.academicYear !== currentAcademicYear) {
        patch.academicYear = payload.academicYear;
        expected.academicYear = classRoom.academicYear;
      }

      if (actions?.updateClass) {
        let result = actions.updateClass(classRoom.id, patch, expected);
        if (result?.then) result = await result;
        if (!result || result.success === false) {
          showError(result?.error?.message || "Gagal menyimpan perubahan kelas.");
          return;
        }
      }

      showClassSettingsModal = false;
      render();
    });

    modal.append(form);

    // Divider
    modal.append(createElement("hr", "class-settings-divider"));

    // Status Section (Arsipkan / Pulihkan)
    const isArchived = classRoom.status === "archived";
    const statusBox = createElement("div", "class-settings-action-block status-block");
    const statusTitle = createElement("strong", "", isArchived ? "Status: Diarsipkan" : "Status: Kelas Aktif");
    const statusDesc = createElement(
      "p",
      "text-subtle text-xs",
      isArchived
        ? "Kelas ini saat ini berstatus Diarsipkan. Jadwal dinonaktifkan. Data siswa, asesmen, dan laporan tetap tersimpan aman. Pulihkan untuk memunculkannya kembali pada daftar kelas aktif."
        : "Arsipkan kelas ini untuk memindahkannya dari daftar utama ke tab Arsip. Seluruh data siswa, asesmen, nilai, riwayat pertumbuhan, observasi, dan laporan tetap tersimpan aman. Jadwal terkait kelas ini akan dinonaktifkan."
    );

    const statusActionBtn = createElement(
      "button",
      isArchived ? "primary-action compact-action" : "btn-tool compact-action",
      isArchived ? "♻️ Pulihkan Kelas" : "📦 Arsipkan Kelas"
    );
    statusActionBtn.type = "button";
    statusActionBtn.addEventListener("click", async () => {
      if (isArchived) {
        if (actions?.restoreClass) {
          let res = actions.restoreClass(classRoom.id);
          if (res?.then) res = await res;
          if (!res || res.success === false) {
            showError(res?.error?.message || "Gagal memulihkan kelas.");
            return;
          }
        }
        showClassSettingsModal = false;
        render();
      } else {
        const confirmArchive = window.confirm(
          `Arsipkan Kelas "${classRoom.name}"?\n\n` +
          `Kelas akan dipindahkan ke tab Arsip. Jadwal terkait akan dinonaktifkan.\n` +
          `Data siswa, nilai, pertumbuhan, dan laporan tetap tersimpan aman.`
        );
        if (confirmArchive) {
          if (actions?.archiveClass) {
            let res = actions.archiveClass(classRoom.id);
            if (res?.then) res = await res;
            if (!res || res.success === false) {
              showError(res?.error?.message || "Gagal mengarsipkan kelas.");
              return;
            }
          }
          showClassSettingsModal = false;
          render();
        }
      }
    });

    statusBox.append(statusTitle, statusDesc, statusActionBtn);
    modal.append(statusBox);

    // Danger Zone (Hapus Kelas)
    const classStudents = (state.students || []).filter((s) => s.classId === classRoom.id);
    const dangerBox = createElement("div", "class-settings-action-block danger-block");
    const dangerTitle = createElement("strong", "text-red-700 dark:text-red-400", "Zona Bahaya");
    const dangerDesc = createElement(
      "p",
      "text-subtle text-xs",
      `Hapus kelas "${classRoom.name}" permanen beserta ${classStudents.length} siswa dan seluruh riwayat asesmen serta laporannya. Tindakan ini tidak dapat dibatalkan.`
    );
    const deleteBtn = createElement("button", "btn-tool text-red-600 dark:text-red-400 compact-action", "🗑️ Hapus Kelas Permanen");
    deleteBtn.type = "button";
    deleteBtn.addEventListener("click", async () => {
      const confirmDelete = await showConfirmModal({
        title: "Hapus Kelas Permanen",
        message: `Hapus kelas "${classRoom.name}" permanen?\n\nTerdapat ${classStudents.length} siswa di kelas ini.\n\nPERINGATAN: Tindakan ini permanen dan tidak dapat dibatalkan. Seluruh data siswa, sesi mengajar, absensi, hasil asesmen, riwayat pertumbuhan, observasi, jadwal, dan laporan eksklusif milik kelas ini akan dihapus.`,
        confirmText: "Hapus Permanen",
        cancelText: "Batal",
        danger: true
      });
      if (!confirmDelete) {
        return;
      }
      if (actions?.deleteClass) {
        let res = actions.deleteClass(classRoom.id, true);
        if (res?.then) res = await res;
        if (res?.cancelled) {
          return;
        }
        if (!res || res.success === false) {
          showError(res?.error?.message || "Gagal menghapus kelas.");
          return;
        }
      }
      showClassSettingsModal = false;
      classUi.selectedClassId = null;
      classUi.mode = "list";
      classUi.activeAssessmentSessionId = null;
      render();
    });

    dangerBox.append(dangerTitle, dangerDesc, deleteBtn);
    modal.append(dangerBox);

    backdrop.append(modal);
    return backdrop;
  }

  function formatIndoDate(dateStr) {
    if (!dateStr) return "-";
    const parts = String(dateStr).split("-");
    if (parts.length !== 3) return dateStr;
    const [y, m, d] = parts;
    const months = [
      "Januari", "Februari", "Maret", "April", "Mei", "Juni",
      "Juli", "Agustus", "September", "Oktober", "November", "Desember"
    ];
    const mIdx = Number(m) - 1;
    if (months[mIdx]) {
      return `${Number(d)} ${months[mIdx]} ${y}`;
    }
    return dateStr;
  }

  function renderAddStudentModal(classRoom) {
    const backdrop = createElement("div", "modal-backdrop");
    const modal = createElement("div", "modal-card modal-card-wide");

    let currentTab = "manual"; // "manual" | "excel"
    let parsedExcelData = null;
    let isParsingExcel = false;
    let excelError = null;

    const header = createElement("div", "modal-header-row");
    header.append(createElement("h2", "modal-title", `Tambah Siswa ke ${classRoom.name}`));
    const closeBtn = createElement("button", "modal-close-btn", "✕");
    closeBtn.addEventListener("click", () => {
      showAddStudentModal = false;
      render();
    });
    header.append(closeBtn);
    modal.append(header);

    // Sub-tab Navigation
    const tabNav = createElement("div", "sub-tabs-row");
    const manualTabBtn = createElement("button", "sub-tab-btn active", "✏️ Input Manual");
    manualTabBtn.type = "button";
    const excelTabBtn = createElement("button", "sub-tab-btn", "📊 Import Excel (.xlsx)");
    excelTabBtn.type = "button";

    tabNav.append(manualTabBtn, excelTabBtn);
    modal.append(tabNav);

    const bodyContainer = createElement("div", "modal-tab-body");
    modal.append(bodyContainer);

    function renderModalBody() {
      bodyContainer.replaceChildren();
      manualTabBtn.className = `sub-tab-btn ${currentTab === "manual" ? "active" : ""}`;
      excelTabBtn.className = `sub-tab-btn ${currentTab === "excel" ? "active" : ""}`;

      if (currentTab === "manual") {
        renderManualForm();
      } else {
        renderExcelImport();
      }
    }

    manualTabBtn.addEventListener("click", () => {
      currentTab = "manual";
      renderModalBody();
    });

    excelTabBtn.addEventListener("click", () => {
      currentTab = "excel";
      renderModalBody();
    });

    function renderManualForm() {
      const form = createElement("form", "master-form");
      const photoPicker = createPhotoPickerField();

      form.append(
        photoPicker,
        createField({ label: "Nama Lengkap Siswa", name: "name", required: true }),
        createField({ label: "Nomor Induk Siswa (NIS)", name: "studentNumber" }),
        createSelectField({
          label: "Jenis Kelamin",
          name: "gender",
          options: [
            { value: "male", label: "Laki-laki" },
            { value: "female", label: "Perempuan" }
          ]
        }),
        createField({ label: "Tanggal Lahir", name: "birthDate", type: "date" }),
        createSelectField({
          label: "Tag Kesehatan / Kebugaran",
          name: "tagId",
          options: [
            { value: "", label: "-- Tanpa Tag Khusus --" },
            ...(state.studentTags || []).map((t) => ({ value: t.id, label: t.name }))
          ]
        }),
        createField({ label: "Catatan Guru (Kesehatan/Karakter)", name: "noteText" })
      );

      const btnRow = createElement("div", "modal-btn-row");
      const submitBtn = createElement("button", "primary-action", "Simpan Siswa");
      submitBtn.type = "submit";
      btnRow.append(submitBtn);
      form.append(btnRow);

      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const payload = formToObject(form);
        const photo = photoPicker.getPhoto();
        if (actions?.createStudent) {
          let result = actions.createStudent({
            ...payload,
            classId: classRoom.id,
            photo
          });
          if (result?.then) result = await result;
          if (result?.success === true) {
            showAddStudentModal = false;
            render();
            return;
          }
        }
        showToast("Penyimpanan gagal.\n\nData belum berhasil disimpan ke perangkat.\nKemungkinan ruang penyimpanan browser penuh atau tidak tersedia.");
      });

      bodyContainer.append(form);
    }

    function renderExcelImport() {
      const wrapper = createElement("div", "excel-import-panel");

      // Guidance Note
      const infoBox = createElement("div", "notice-box");
      const infoTitle = createElement("strong", null, "Petunjuk Import Excel");
      const infoList = createElement("ul", "text-xs text-subtle");
      const li1 = createElement("li", null, "• Nama siswa wajib.");
      const li2 = createElement("li", null, "• NIS, jenis kelamin, dan tanggal lahir boleh dikosongkan.");
      const li3 = createElement("li", null, `• Siswa otomatis dimasukkan ke kelas: ${classRoom.name}.`);
      infoList.append(li1, li2, li3);
      infoBox.append(infoTitle, infoList);
      wrapper.append(infoBox);

      // Template Download Toolbar
      const templateRow = createElement("div", "template-download-row");
      const dlBtn = createElement("button", "btn-tool");
      dlBtn.type = "button";
      dlBtn.append(ICONS.download(15), document.createTextNode(" Download Template Excel"));
      dlBtn.addEventListener("click", () => {
        try {
          downloadStudentTemplateExcel();
          showToast("Template Excel siswa berhasil diunduh.");
        } catch (err) {
          showToast(`Gagal mengunduh template: ${err.message}`);
        }
      });
      templateRow.append(dlBtn);
      wrapper.append(templateRow);

      if (isParsingExcel) {
        const loadingBox = createElement("div", "empty-copy text-sm", "Sedang memproses dan membaca file Excel...");
        wrapper.append(loadingBox);
        bodyContainer.append(wrapper);
        return;
      }

      if (excelError) {
        const errBox = createElement("div", "invalid-rows-warning");
        errBox.append(
          createElement("strong", "block text-xs font-semibold", "Gagal Membaca File:"),
          createElement("p", "text-xs mt-1", excelError)
        );
        const retryBtn = createElement("button", "btn-tool text-xs mt-2", "Pilih File Lain");
        retryBtn.type = "button";
        retryBtn.addEventListener("click", () => {
          excelError = null;
          parsedExcelData = null;
          renderModalBody();
        });
        errBox.append(retryBtn);
        wrapper.append(errBox);
      }

      if (!parsedExcelData) {
        // Upload Dropzone
        const dropzone = createElement("div", "file-dropzone");
        const dropIcon = ICONS.upload(28);
        const dropTitle = createElement("p", "dropzone-title", "Pilih atau Tarik File Excel (.xlsx) ke sini");
        const dropHint = createElement("p", "dropzone-sub", "Format file: Sheet SISWA dengan kolom nama_siswa, nis, jenis_kelamin, tanggal_lahir");

        const fileInput = document.createElement("input");
        fileInput.type = "file";
        fileInput.accept = ".xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel";
        fileInput.style.display = "none";

        const chooseBtn = createElement("button", "primary-action compact-action mt-2", "Pilih File Excel");
        chooseBtn.type = "button";
        chooseBtn.addEventListener("click", () => fileInput.click());

        fileInput.addEventListener("change", async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;

          isParsingExcel = true;
          excelError = null;
          renderModalBody();

          try {
            const result = await parseStudentExcelFile(file, {
              existingStudents: state.students || [],
              targetClassId: classRoom.id
            });
            parsedExcelData = result;
          } catch (err) {
            excelError = err.message || "Terjadi kesalahan saat membaca file Excel.";
          } finally {
            isParsingExcel = false;
            renderModalBody();
          }
        });

        dropzone.addEventListener("dragover", (e) => {
          e.preventDefault();
          dropzone.classList.add("dragover");
        });
        dropzone.addEventListener("dragleave", () => {
          dropzone.classList.remove("dragover");
        });
        dropzone.addEventListener("drop", async (e) => {
          e.preventDefault();
          dropzone.classList.remove("dragover");
          const file = e.dataTransfer?.files?.[0];
          if (!file) return;

          isParsingExcel = true;
          excelError = null;
          renderModalBody();

          try {
            const result = await parseStudentExcelFile(file, {
              existingStudents: state.students || [],
              targetClassId: classRoom.id
            });
            parsedExcelData = result;
          } catch (err) {
            excelError = err.message || "Terjadi kesalahan saat membaca file Excel.";
          } finally {
            isParsingExcel = false;
            renderModalBody();
          }
        });

        dropzone.append(dropIcon, dropTitle, dropHint, chooseBtn, fileInput);
        wrapper.append(dropzone);
      } else {
        // Preview state with Vertical Cards
        const { rows, summary } = parsedExcelData;

        // Summary Header Box
        const summaryBox = createElement("div", "import-summary-header");
        const countTitle = createElement("p", "summary-title-count", `${summary.total} siswa ditemukan`);
        const pillsWrap = createElement("div", "import-summary-badges");

        const readyPill = createElement("span", "summary-pill pill-success", `✓ ${summary.valid} siap`);
        pillsWrap.append(readyPill);

        if (summary.warning > 0) {
          const warnPill = createElement("span", "summary-pill pill-warning", `⚠ ${summary.warning} peringatan`);
          pillsWrap.append(warnPill);
        }

        const skippedCount = (summary.duplicate || 0) + (summary.invalid || 0);
        if (skippedCount > 0) {
          const skipPill = createElement("span", "summary-pill pill-error", `⛔ ${skippedCount} dilewati`);
          pillsWrap.append(skipPill);
        }

        summaryBox.append(countTitle, pillsWrap);
        wrapper.append(summaryBox);

        if (summary.total === 0) {
          wrapper.append(
            createElement(
              "p",
              "empty-copy text-sm",
              "Tidak ditemukan baris data siswa pada sheet SISWA."
            )
          );
        } else {
          // Vertical Cards Container
          const cardsContainer = createElement("div", "import-cards-scroll");

          rows.forEach((r) => {
            const { rowNumber, student, status, messages } = r;
            const card = createElement("article", `student-preview-card card-status-${status}`);

            const topRow = createElement("div", "preview-card-top");
            let iconText = "✓";
            if (status === "warning") iconText = "⚠";
            else if (status === "duplicate" || status === "invalid") iconText = "⛔";

            const nameHeader = createElement(
              "strong",
              "preview-student-name",
              `${iconText} ${student.name || `(Tanpa Nama - Baris ${rowNumber})`}`
            );
            topRow.append(nameHeader);

            const metaRow = createElement("div", "preview-student-meta text-xs text-subtle");
            const nisText = `NIS: ${student.studentNumber || "-"}`;
            const genderText =
              student.gender === "male"
                ? "Laki-laki"
                : student.gender === "female"
                  ? "Perempuan"
                  : "-";
            const birthText = student.birthDate ? formatIndoDate(student.birthDate) : "-";

            if (status === "warning" && !student.gender) {
              metaRow.append(createElement("p", null, nisText));
              metaRow.append(createElement("p", null, `Jenis kelamin: ${genderText} • ${birthText}`));
            } else {
              metaRow.append(createElement("p", null, nisText));
              metaRow.append(createElement("p", null, `${genderText} • ${birthText}`));
            }

            card.append(topRow, metaRow);

            if (Array.isArray(messages) && messages.length > 0) {
              const msgBox = createElement("div", "preview-card-messages");
              messages.forEach((msg) => {
                const msgClass = status === "warning" ? "preview-msg-warning" : "preview-msg-error";
                msgBox.append(createElement("p", msgClass, msg));
              });
              card.append(msgBox);
            }

            cardsContainer.append(card);
          });

          wrapper.append(cardsContainer);
        }

        const actionRow = createElement("div", "modal-btn-row mt-3");
        const changeFileBtn = createElement("button", "btn-tool", "Ganti File");
        changeFileBtn.type = "button";
        changeFileBtn.addEventListener("click", () => {
          parsedExcelData = null;
          excelError = null;
          renderModalBody();
        });

        const importBtn = createElement(
          "button",
          "primary-action",
          `Simpan ${summary.importable} Siswa ke ${classRoom.name}`
        );
        importBtn.type = "button";
        importBtn.disabled = summary.importable === 0;
        importBtn.addEventListener("click", async () => {
          const importableRows = rows.filter(
            (r) => r.status === "valid" || r.status === "warning"
          );
          const studentsToImport = importableRows.map((r) => ({
            name: r.student.name,
            studentNumber: r.student.studentNumber || "",
            gender: r.student.gender || "",
            birthDate: r.student.birthDate || "",
            classId: classRoom.id
          }));

          let result = actions?.batchCreateStudents
            ? actions.batchCreateStudents(studentsToImport)
            : null;
          if (result?.then) result = await result;

          if (result?.success === true) {
            showToast(`✓ ${studentsToImport.length} siswa berhasil ditambahkan ke ${classRoom.name}`);
            showAddStudentModal = false;
            render();
          } else {
            showToast("Penyimpanan gagal.\n\nData belum berhasil disimpan ke perangkat.\nKemungkinan ruang penyimpanan browser penuh atau tidak tersedia.");
          }
        });

        actionRow.append(changeFileBtn, importBtn);
        wrapper.append(actionRow);
      }

      bodyContainer.append(wrapper);
    }

    renderModalBody();
    backdrop.append(modal);
    return backdrop;
  }

  function renderClassGrowthScreening(classId) {
    const classRoom = (state.classes || []).find((c) => c.id === classId);
    if (!classRoom) {
      classUi.selectedClassId = null;
      classUi.mode = "list";
      render();
      return;
    }

    const classStudents = (state.students || []).filter((s) => s.classId === classRoom.id);

    const backBtn = createElement("button", "btn-back-nav");
    backBtn.type = "button";
    backBtn.append(document.createTextNode(`← Kembali ke Detail ${classRoom.name}`));
    backBtn.addEventListener("click", () => {
      navigateBackToClassDetail();
    });
    container.append(backBtn);

    const header = createElement("header", "screen-header-row");
    const titleGroup = createElement("div");
    const eyebrow = createElement("p", "eyebrow");
    eyebrow.append(ICONS.chart(15), document.createTextNode(" Pemeriksaan Berkala"));
    titleGroup.append(
      eyebrow,
      createElement("h1", "screen-title", `Pemeriksaan Pertumbuhan: ${classRoom.name}`),
      createElement("p", "screen-copy", `Catat pengukuran tinggi badan (TB) dan berat badan (BB) seluruh siswa kelas ${classRoom.name}. Data akan otomatis tersimpan sebagai riwayat GrowthRecord.`)
    );
    header.append(titleGroup);
    container.append(header);

    if (classStudents.length === 0) {
      const emptyCard = createElement("div", "empty-state-card");
      emptyCard.append(
        createElement("p", "empty-copy", "Belum ada siswa di kelas ini."),
        createElement("p", "screen-copy", "Tambahkan siswa terlebih dahulu sebelum melakukan pemeriksaan pertumbuhan.")
      );
      container.append(emptyCard);
      return;
    }

    const form = createElement("form", "growth-screening-form");

    // Top Controls
    const topBar = createElement("div", "growth-screening-top");
    const dateField = createElement("label", "screening-date-field");
    dateField.append(createElement("span", "field-label", "Tanggal Pengukuran:"));
    const dateInput = document.createElement("input");
    dateInput.type = "date";
    dateInput.className = "screening-date-input";
    dateInput.required = true;
    dateInput.value = new Date().toISOString().slice(0, 10);
    dateField.append(dateInput);

    const exportExcelBtn = createElement(
      "button",
      "btn-tool growth-export-btn min-h-[44px] flex items-center justify-center gap-2 font-bold"
    );
    exportExcelBtn.type = "button";
    exportExcelBtn.append(ICONS.download(16), document.createTextNode(" Unduh Riwayat Excel"));

    topBar.append(dateField, exportExcelBtn);
    form.append(topBar);

    // Table of students
    const tableCard = createElement("div", "growth-screening-card");
    const table = createElement("table", "growth-screening-table");
    const thead = createElement("thead");
    thead.innerHTML = `
      <tr>
        <th style="width: 44px; text-align: center;">No</th>
        <th>Nama Siswa</th>
        <th style="min-width: 130px;">Tinggi Badan (cm)</th>
        <th style="min-width: 130px;">Berat Badan (kg)</th>
        <th style="min-width: 140px;">Data Terakhir</th>
      </tr>
    `;
    table.append(thead);

    const tbody = createElement("tbody");
    const studentInputs = [];

    classStudents.forEach((student, idx) => {
      const tr = createElement("tr", "growth-screening-row");

      // Find latest growth record
      const records = (state.growthRecords || [])
        .filter((g) => g.studentId === student.id)
        .sort((a, b) => (a.date > b.date ? 1 : -1));
      const latest = records.length > 0 ? records[records.length - 1] : null;

      const prevHeight = latest?.heightCm ?? student.heightCm ?? "";
      const prevWeight = latest?.weightKg ?? student.weightKg ?? "";
      const prevInfo = latest
        ? `${latest.date}: ${latest.heightCm || "-"}cm / ${latest.weightKg || "-"}kg`
        : (student.heightCm || student.weightKg
            ? `Awal: ${student.heightCm || "-"}cm / ${student.weightKg || "-"}kg`
            : "Belum ada");

      // Col 1: Index
      const tdIdx = createElement("td", "screening-col-idx text-center text-subtle", `${idx + 1}`);

      // Col 2: Student
      const tdStudent = createElement("td", "screening-col-student");
      const studentCell = createElement("div", "screening-student-cell");
      const avatar = createStudentAvatar(student, "screening-student-avatar");
      const meta = createElement("div");
      meta.append(
        createElement("strong", "student-name-text", student.name),
        createElement("div", "text-subtle text-xs", `NIS: ${student.studentNumber || "-"} • ${student.gender === "female" ? "P" : "L"}`)
      );
      studentCell.append(avatar, meta);
      tdStudent.append(studentCell);

      // Col 3: Height
      const tdHeight = createElement("td", "screening-col-height");
      const hLabel = createElement("label", "screening-input-label", "Tinggi Badan (cm)");
      const hInput = document.createElement("input");
      hInput.type = "number";
      hInput.step = "0.1";
      hInput.min = "0";
      hInput.inputMode = "decimal";
      hInput.className = "screening-num-input";
      hInput.placeholder = "TB (cm)";
      tdHeight.append(hLabel, hInput);

      // Col 4: Weight
      const tdWeight = createElement("td", "screening-col-weight");
      const wLabel = createElement("label", "screening-input-label", "Berat Badan (kg)");
      const wInput = document.createElement("input");
      wInput.type = "number";
      wInput.step = "0.1";
      wInput.min = "0";
      wInput.inputMode = "decimal";
      wInput.className = "screening-num-input";
      wInput.placeholder = "BB (kg)";
      tdWeight.append(wLabel, wInput);

      // Col 5: Last recorded
      const tdPrev = createElement("td", "screening-col-prev");
      const prevLabel = createElement("span", "screening-prev-label", "Data terakhir:");
      const prevVal = createElement("span", "screening-prev-val", prevInfo);
      tdPrev.append(prevLabel, prevVal);

      tr.append(tdIdx, tdStudent, tdHeight, tdWeight, tdPrev);
      tbody.append(tr);

      studentInputs.push({
        student,
        hInput,
        wInput
      });
    });

    table.append(tbody);
    tableCard.append(table);
    form.append(tableCard);

    // Bottom Action buttons
    const actionsBar = createElement("div", "screening-actions-bar");
    const saveBtn = createElement("button", "primary-action", "Simpan Pemeriksaan Kelas");
    saveBtn.type = "submit";

    const cancelBtn = createElement("button", "btn-tool", "Batal");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => {
      navigateBackToClassDetail();
    });

    actionsBar.append(saveBtn, cancelBtn);
    form.append(actionsBar);

    let isGrowthDirty = false;
    form.addEventListener("input", () => {
      isGrowthDirty = studentInputs.some(({ hInput, wInput }) => hInput.value.trim() !== "" || wInput.value.trim() !== "");
    });
    registerDirtyGuard(() => isGrowthDirty);

    exportExcelBtn.addEventListener("click", async () => {
      const hasUnsavedInputs = studentInputs.some(
        ({ hInput, wInput }) => hInput.value.trim() !== "" || wInput.value.trim() !== ""
      );

      const latestState = (() => {
        try {
          const fresh = loadState();
          if (
            fresh &&
            ((Number.isFinite(Number(fresh._storageRevision)) && Number(fresh._storageRevision) > 0) ||
              (fresh.classes?.length > 0) ||
              (fresh.students?.length > 0) ||
              (fresh.growthRecords?.length > 0))
          ) {
            return fresh;
          }
        } catch (_) {}
        return latestClassesScreenState || state || {};
      })();

      const exportClassRoom = (latestState.classes || []).find((c) => c.id === classRoom.id) || classRoom;
      const latestClassStudents = (latestState.students || []).filter((s) => s.classId === classRoom.id);
      const exportStudents = latestClassStudents.length > 0 ? latestClassStudents : classStudents;
      const growthRecords = latestState.growthRecords || [];
      const history = collectClassGrowthHistory({
        students: exportStudents,
        growthRecords
      });

      if (history.totalRecords === 0) {
        const emptyMsg = hasUnsavedInputs
          ? "Belum ada riwayat pengukuran pertumbuhan yang tersimpan untuk kelas ini.\n\nInput yang baru diisikan pada formulir belum disimpan. Klik 'Simpan Pemeriksaan Kelas' terlebih dahulu sebelum mengunduh Excel."
          : "Belum ada riwayat pengukuran pertumbuhan yang tersimpan untuk kelas ini.";
        showToast("Belum ada riwayat pengukuran untuk kelas ini.");
        void showInfoModal({
          title: "Belum Ada Riwayat Pengukuran",
          message: emptyMsg,
          tone: "info"
        });
        return;
      }

      if (hasUnsavedInputs) {
        const proceed = await showConfirmModal({
          title: "Ada Input Belum Disimpan",
          message:
            "Terdapat data tinggi atau berat badan pada formulir yang belum disimpan.\n\nFile Excel hanya mengekspor seluruh riwayat pengukuran yang sudah tersimpan.\n\nTetap lanjutkan mengunduh riwayat Excel?",
          confirmText: "Tetap Unduh Riwayat",
          cancelText: "Batal",
          danger: false
        });
        if (!proceed) return;
      }

      try {
        const exportResult = exportGrowthScreeningToExcel({
          classRoom: exportClassRoom,
          students: exportStudents,
          growthRecords,
          schools: latestState.schools || []
        });
        showToast(`✓ Riwayat pertumbuhan diunduh: ${exportResult.filename}`);
      } catch (err) {
        console.error("[GROWTH EXCEL EXPORT ERROR]", err);
        const errMsg = err?.message || "Terjadi kesalahan saat membuat file Excel.";
        showToast(`Gagal mengunduh Excel: ${errMsg}`);
        void showInfoModal({
          title: "Gagal Mengunduh Excel",
          message: `File Excel riwayat pengukuran pertumbuhan tidak dapat dibuat.\n\nPenyebab: ${errMsg}`,
          tone: "error"
        });
      }
    });

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const measureDate = dateInput.value || new Date().toISOString().slice(0, 10);
      const recordsToSave = [];

      studentInputs.forEach(({ student, hInput, wInput }) => {
        const hVal = hInput.value.trim();
        const wVal = wInput.value.trim();

        const hasH = hVal !== "" && !isNaN(Number(hVal));
        const hasW = wVal !== "" && !isNaN(Number(wVal));

        if (hasH || hasW) {
          recordsToSave.push({
            studentId: student.id,
            date: measureDate,
            heightCm: hasH ? Number(hVal) : null,
            weightKg: hasW ? Number(wVal) : null,
            note: `Pemeriksaan Kelas ${classRoom.name}`
          });
        }
      });

      if (recordsToSave.length === 0) {
        window.alert("Tidak ada data tinggi atau berat badan yang diisi untuk disimpan.");
        return;
      }

      if (actions?.createGrowthRecord) {
        let saveRes = actions.createGrowthRecord(recordsToSave);
        if (saveRes?.then) saveRes = await saveRes;
        if (saveRes && saveRes.success === false) {
          return;
        }
      }

      isGrowthDirty = false;
      unregisterDirtyGuard();
      showToast("Pemeriksaan tersimpan");
      navigateBackToClassDetail(null, true);
    });

    container.append(form);
  }

  function renderClassAssessmentsList(assessments, classRoom, students) {
    function openImportAssessment(targetClass) {
      openAssessmentImportModal({
        classRoom: targetClass,
        existingDefinitions: state.assessmentDefinitions || [],
        existingSessions: state.assessmentSessions || [],
        getExistingDefinitions: () => getLatestAssessmentStoreState(state).assessmentDefinitions || [],
        getExistingSessions: () => getLatestAssessmentStoreState(state).assessmentSessions || [],
        workspaceId: actions?.workspaceId ?? null,
        workspaceSignal: actions?.workspaceSignal,
        isWorkspaceActive: () => !actions?.workspaceSignal?.aborted,
        onImport: async ({ packageData, targetClassId, newDefinitions, newSessions, count }) => {
          if (count > 0 || (newDefinitions && newDefinitions.length > 0)) {
            if (!actions?.batchImportAssessmentPackage) {
              return {
                success: false,
                error: new Error("Layanan penyimpanan impor asesmen tidak tersedia.")
              };
            }
            let importRes = actions.batchImportAssessmentPackage({
              packageData,
              targetClassId,
              newDefinitions,
              newSessions
            });
            if (importRes?.then) importRes = await importRes;
            if (!importRes || importRes.success === false) {
              return {
                success: false,
                error: importRes?.error || new Error("Gagal menyimpan paket asesmen.")
              };
            }
            const finalCount = Number.isFinite(importRes.importedCount) ? importRes.importedCount : count;
            if (finalCount > 0 || (importRes.newDefinitions?.length ?? 0) > 0) {
              showToast(`✓ ${finalCount} asesmen berhasil ditambahkan.`);
              render();
              return { success: true, importedCount: finalCount };
            }
            render();
            return {
              success: false,
              error: new Error("Asesmen sudah aktif di kelas ini atau mengalami konflik versi setelah sinkronisasi terbaru.")
            };
          }
          showToast("Tidak ada asesmen baru yang diimport.");
          return {
            success: false,
            error: new Error("Tidak ada asesmen baru yang dapat diimport.")
          };
        }
      });
    }

    if (assessments.length === 0) {
      const emptyCard = createElement("div", "empty-state-card");
      emptyCard.append(
        createElement("p", "empty-copy", `Belum ada asesmen yang dijadwalkan untuk ${classRoom.name}.`),
        createElement(
          "p",
          "screen-copy",
          "Tambahkan instrumen dan rubrik penilaian langsung atau import paket asesmen untuk mulai mengukur capaian pembelajaran siswa di kelas ini."
        )
      );

      const actionGroup = createElement("div", "flex flex-wrap gap-2 justify-center mt-3");

      const addBtn = createElement("button", "primary-action compact-action min-h-[44px]");
      addBtn.type = "button";
      addBtn.append(ICONS.plus(16), document.createTextNode(" + Buat Asesmen"));
      addBtn.addEventListener("click", () => {
        openCreateAssessment(classRoom.id);
      });

      const importBtn = createElement("button", "btn-tool compact-action min-h-[44px]");
      importBtn.type = "button";
      importBtn.append(ICONS.download(16), document.createTextNode(" ↓ Import Asesmen"));
      importBtn.addEventListener("click", () => {
        openImportAssessment(classRoom);
      });

      actionGroup.append(addBtn, importBtn);
      emptyCard.append(actionGroup);

      container.append(emptyCard);
      return;
    }

    const purposeMap = {
      pretest: "Pretest / Asesmen Awal",
      formative: "Harian / Formatif",
      posttest: "Posttest",
      summative: "Sumatif Materi",
      midterm: "UTS / STS",
      final: "UAS / SAS"
    };

    const typeMap = {
      written: "Tes Tertulis",
      oral: "Tes Lisan",
      practice: "Praktik",
      observation: "Observasi"
    };

    const listHeader = createElement("div", "flex items-center justify-between flex-wrap gap-2 mb-4");
    const heading = createElement("h3", "section-title font-bold text-base", `Daftar Asesmen (${assessments.length})`);

    const headerActions = createElement("div", "flex items-center flex-wrap gap-2");
    const createBtn = createElement("button", "primary-action compact-action min-h-[44px]");
    createBtn.type = "button";
    createBtn.append(ICONS.plus(16), document.createTextNode(" + Buat Asesmen"));
    createBtn.addEventListener("click", () => {
      openCreateAssessment(classRoom.id);
    });

    const importBtn = createElement("button", "btn-tool compact-action min-h-[44px]");
    importBtn.type = "button";
    importBtn.append(ICONS.download(16), document.createTextNode(" ↓ Import Asesmen"));
    importBtn.addEventListener("click", () => {
      openImportAssessment(classRoom);
    });

    headerActions.append(createBtn, importBtn);
    listHeader.append(heading, headerActions);
    container.append(listHeader);

    const grid = createElement("div", "assessment-sessions-grid");

    assessments.forEach((as) => {
      const def = (state.assessmentDefinitions || []).find((d) => d.id === as.definitionId);
      const card = createElement("article", "assessment-item-card");

      const topRow = createElement("div", "assessment-card-header");
      const titleGroup = createElement("div");

      const pLabel = purposeMap[as.purpose] || as.purpose || "Asesmen";
      const tLabel = typeMap[def?.assessmentType] || (def?.assessmentType || "Praktik");
      const mLabel = def?.method === "numeric" ? "Nilai Angka" : def?.method === "stopwatch" ? "Stopwatch" : (def?.rubricScale ? `Rubrik 1–${def.rubricScale}` : (as.rubricSnapshot?.scale ? `Rubrik 1–${as.rubricSnapshot.scale}` : "Rubrik 1–5"));

      titleGroup.append(
        createElement("h3", "assessment-card-title", as.title),
        createElement("p", "assessment-card-meta", `${pLabel} • ${tLabel} • ${mLabel}${as.date ? ` • ${as.date}` : ""}`)
      );
      topRow.append(titleGroup);
      card.append(topRow);

      if (Array.isArray(as.materials) && as.materials.length > 0) {
        const matRow = createElement("div", "assessment-materials-row");
        matRow.append(createElement("span", "", `Materi: ${as.materials.join(", ")}`));
        card.append(matRow);
      }

      // Helper to check if student is completely scored
      const isStudentComplete = (studentId) => {
        const res = (state.assessmentResults || []).find(
          (r) => r.assessmentSessionId === as.id && r.studentId === studentId
        );
        if (!res) return false;
        const items = Array.isArray(as.itemsSnapshot) ? as.itemsSnapshot : [];
        if (items.length > 0) {
          const itemResList = Array.isArray(res.itemResults) ? res.itemResults : [];
          return items.every((it) => {
            const match = itemResList.find((ir) => ir.itemId === it.id);
            return match && match.rubricLevel !== undefined && match.rubricLevel !== null && !Number.isNaN(Number(match.rubricLevel));
          });
        }
        return res.value !== "" && res.value !== undefined && res.value !== null;
      };

      // Progress calculation per assessmentSessionId
      const scoredCount = students.filter((st) => isStudentComplete(st.id)).length;

      const total = students.length;
      const pct = total > 0 ? Math.round((scoredCount / total) * 100) : 0;

      const progressSection = createElement("div", "assessment-progress-section");
      progressSection.append(
        createElement("div", "assessment-progress-text", `${scoredCount} dari ${total} siswa dinilai (${pct}%)`)
      );

      const progWrap = createElement("div", "att-progress-wrap");
      const progBar = createElement("div", "att-progress-bar");
      progBar.style.width = `${pct}%`;
      progWrap.append(progBar);
      progressSection.append(progWrap);
      card.append(progressSection);

      const actionRow = createElement("div", "assessment-card-actions flex items-center justify-between gap-2 pt-2");
      const startBtn = createElement("button", "primary-action compact-action flex-1 min-h-[44px]", scoredCount > 0 ? "Lanjutkan Penilaian" : "Mulai Penilaian");
      startBtn.type = "button";
      startBtn.addEventListener("click", () => {
        openScoring(classRoom.id, as.id);
      });

      // ⋯ menu for card actions (Export Asesmen Choice)
      const menuWrap = createElement("div", "relative assessment-card-menu");
      const menuBtn = createElement("button", "btn-tool compact-action min-h-[44px] min-w-[44px] flex items-center justify-center");
      menuBtn.type = "button";
      menuBtn.setAttribute("aria-label", "Menu opsi asesmen");
      menuBtn.append(ICONS.moreHorizontal(18));

      const dropdown = createElement("div", "assessment-card-dropdown");
      
      const menuTitle = createElement("p", "assessment-card-menu-title", "Export Asesmen");
      
      const exportExcelBtn = createElement("button", "assessment-card-menu-item");
      exportExcelBtn.type = "button";
      exportExcelBtn.append(ICONS.download(16), document.createTextNode("Excel (.xlsx)"));
      exportExcelBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        dropdown.classList.remove("dropdown-open");
        const expResult = exportAssessmentSessionToExcelFile(as, def);
        showToast(`✓ Asesmen diekspor: ${expResult.filename}`);
      });

      const exportJsonBtn = createElement("button", "assessment-card-menu-item");
      exportJsonBtn.type = "button";
      exportJsonBtn.append(ICONS.download(16), document.createTextNode("JSON (.json)"));
      exportJsonBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        dropdown.classList.remove("dropdown-open");
        const expResult = exportAssessmentSessionToJsonFile(as, def);
        showToast(`✓ Asesmen diekspor: ${expResult.filename}`);
      });

      const cancelMenuBtn = createElement("button", "assessment-card-menu-item item-cancel");
      cancelMenuBtn.type = "button";
      cancelMenuBtn.textContent = "Batal";
      cancelMenuBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        dropdown.classList.remove("dropdown-open");
      });

      dropdown.append(menuTitle, exportExcelBtn, exportJsonBtn, cancelMenuBtn);
      menuBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const isOpen = dropdown.classList.contains("dropdown-open");
        document.querySelectorAll(".assessment-card-dropdown.dropdown-open").forEach((el) => {
          el.classList.remove("dropdown-open");
        });
        if (!isOpen) {
          dropdown.classList.add("dropdown-open");
        }
      });

      menuWrap.append(menuBtn, dropdown);
      actionRow.append(startBtn, menuWrap);
      card.append(actionRow);

      grid.append(card);
    });

    container.append(grid);
  }

  function renderCreateAssessmentView(classId) {
    const classRoom = (state.classes || []).find((c) => c.id === classId);
    if (!classRoom) {
      classUi.selectedClassId = null;
      classUi.mode = "list";
      render();
      return;
    }

    function getDefaultRubricLevels(scale) {
      if (scale === 3) {
        return [
          { level: 1, label: "Level 1", desc: "Belum mengetahui atau belum mampu memberikan jawaban yang sesuai." },
          { level: 2, label: "Level 2", desc: "Sudah memahami sebagian dan mampu memberikan jawaban yang cukup sesuai." },
          { level: 3, label: "Level 3", desc: "Mampu memberikan jawaban yang benar dan jelas." }
        ];
      }
      if (scale === 4) {
        return [
          { level: 1, label: "Level 1", desc: "Belum mengetahui atau belum mampu memberikan jawaban yang sesuai." },
          { level: 2, label: "Level 2", desc: "Sudah mencoba menjawab, tetapi masih memerlukan banyak arahan." },
          { level: 3, label: "Level 3", desc: "Mampu memberikan jawaban yang benar secara sederhana." },
          { level: 4, label: "Level 4", desc: "Mampu memberikan jawaban yang benar, tepat, dan jelas." }
        ];
      }
      return [
        { level: 1, label: "Level 1", desc: "Belum mengetahui atau belum mampu memberikan jawaban yang sesuai." },
        { level: 2, label: "Level 2", desc: "Sudah mencoba menjawab, tetapi jawaban masih belum tepat." },
        { level: 3, label: "Level 3", desc: "Jawaban belum sepenuhnya benar, tetapi sudah masuk pada konteks yang dinilai." },
        { level: 4, label: "Level 4", desc: "Mampu memberikan jawaban yang benar secara sederhana." },
        { level: 5, label: "Level 5", desc: "Mampu memberikan jawaban yang benar, tepat, dan jelas." }
      ];
    }

    const backBtn = createElement("button", "btn-back-nav");
    backBtn.type = "button";
    backBtn.append(document.createTextNode(`← Kembali ke Detail ${classRoom.name}`));
    backBtn.addEventListener("click", () => {
      navigateBackToClassDetail();
    });
    container.append(backBtn);

    const header = createElement("header", "screen-header-row");
    const titleGroup = createElement("div");
    const eyebrow = createElement("p", "eyebrow");
    eyebrow.append(ICONS.target(15), document.createTextNode(" Buat Asesmen Baru"));
    titleGroup.append(
      eyebrow,
      createElement("h1", "screen-title", `Tambah Asesmen: ${classRoom.name}`),
      createElement(
        "p",
        "screen-copy",
        "Rancang instrumen penilaian, butir pertanyaan, dan rubrik evaluasi capaian siswa."
      )
    );
    header.append(titleGroup);
    container.append(header);

    const form = createElement("form", "master-form");

    let isCreateDirty = false;
    form.addEventListener("input", () => {
      isCreateDirty = true;
    });
    registerDirtyGuard(() => {
      if (!isCreateDirty) return false;
      const payload = formToObject(form);
      return Boolean(
        (payload.name && payload.name.trim()) ||
        (payload.material && payload.material.trim()) ||
        itemsData.some((it) => it.prompt && it.prompt.trim())
      );
    });

    const nameField = createField({
      label: "Nama Asesmen *",
      name: "name",
      placeholder: "Contoh: Asesmen Kebugaran & Gerak Dasar",
      required: true
    });

    const materialField = createField({
      label: "Materi *",
      name: "material",
      placeholder: "Contoh: Gerak Lokomotor & Kebugaran Jasmani",
      required: true
    });

    const purposeField = createSelectField({
      label: "Jenis Asesmen *",
      name: "purpose",
      value: "formative",
      options: [
        { value: "pretest", label: "Pretest" },
        { value: "formative", label: "Harian / Formatif" },
        { value: "posttest", label: "Posttest" },
        { value: "midterm", label: "UTS / STS" },
        { value: "final", label: "UAS / SAS" }
      ],
      required: true
    });

    const typeField = createSelectField({
      label: "Bentuk Asesmen *",
      name: "assessmentType",
      value: "practice",
      options: [
        { value: "oral", label: "Lisan" },
        { value: "written", label: "Tertulis" },
        { value: "practice", label: "Praktik" },
        { value: "observation", label: "Observasi" }
      ],
      required: true
    });

    const scaleField = createSelectField({
      label: "Skala Rubrik *",
      name: "rubricScale",
      value: "5",
      options: [
        { value: "3", label: "3" },
        { value: "4", label: "4" },
        { value: "5", label: "5" }
      ],
      required: true
    });

    form.append(nameField, materialField, purposeField, typeField, scaleField);

    // AI Config Panel
    const rubricAiApiKey = getGeminiApiKey();

    const aiConfigPanel = createElement("div", "ai-rubric-config");
    const aiConfigHeader = createElement("div", "ai-rubric-config-header");
    aiConfigHeader.append(
      createElement("strong", "ai-rubric-title", "🤖 AI Pembuat Rubrik"),
      createElement("span", "text-subtle text-xs", "Gemini AI")
    );

    const aiStatus = createElement(
      "p",
      "ai-rubric-status",
      rubricAiApiKey.trim()
        ? "AI siap digunakan."
        : "AI belum dikonfigurasi. Atur Gemini API Key di Pengaturan → AI."
    );

    let rubricAiDiag = null;
    const aiDiagContainer = createElement("div", "mt-2");
    aiDiagContainer.style.display = "none";

    aiConfigPanel.append(aiConfigHeader, aiStatus, aiDiagContainer);
    form.append(aiConfigPanel);

    let currentScale = 5;
    let itemsData = [
      {
        prompt: "",
        rubricLevels: getDefaultRubricLevels(currentScale)
      }
    ];

    const itemsSection = createElement("div", "mt-6 space-y-4");
    const itemsTitleGroup = createElement("div", "flex items-center justify-between");
    itemsTitleGroup.append(
      createElement("h3", "sub-title font-semibold", "Butir Asesmen"),
      createElement("span", "text-subtle text-xs", "Minimal 1 butir pertanyaan")
    );
    itemsSection.append(itemsTitleGroup);

    const itemsListEl = createElement("div", "space-y-4");
    itemsSection.append(itemsListEl);

    function renderItems() {
      itemsListEl.replaceChildren();

      itemsData.forEach((item, itemIdx) => {
        const itemCard = createElement("div", "border border-slate-200 dark:border-slate-800 rounded-lg p-4 bg-white dark:bg-slate-900 space-y-3");

        const itemHeader = createElement("div", "flex items-center justify-between border-b pb-2 border-slate-100 dark:border-slate-800");
        itemHeader.append(
          createElement("strong", "text-sm text-slate-800 dark:text-slate-200", `Pertanyaan ${itemIdx + 1}`)
        );

        if (itemsData.length > 1) {
          const delItemBtn = createElement("button", "text-button danger-button text-xs", "Hapus Pertanyaan");
          delItemBtn.type = "button";
          delItemBtn.addEventListener("click", () => {
            itemsData.splice(itemIdx, 1);
            renderItems();
          });
          itemHeader.append(delItemBtn);
        }

        itemCard.append(itemHeader);

        // Prompt field
        const promptLabel = createElement("label", "field");
        promptLabel.append(createElement("span", "font-medium text-sm", "Pertanyaan / Instrumen *"));
        const promptTextarea = document.createElement("textarea");
        promptTextarea.className = "input-text";
        promptTextarea.rows = 2;
        promptTextarea.placeholder = "Tuliskan pertanyaan atau butir instrumen...";
        promptTextarea.value = item.prompt || "";
        promptTextarea.required = true;
        promptTextarea.addEventListener("input", (e) => {
          item.prompt = e.target.value;
        });
        promptLabel.append(promptTextarea);
        itemCard.append(promptLabel);

        // AI Generate Rubric button
        const aiBtn = createElement("button", "btn-tool ai-rubric-btn", "✨ Generate Rubrik AI");
        aiBtn.type = "button";
        aiBtn.disabled = false;
        aiBtn.style.cursor = "pointer";

        let aiBusy = false;

        aiBtn.addEventListener("pointerdown", () => {
          aiBtn.classList.add("is-ai-pressed");
        });

        aiBtn.addEventListener("pointerup", () => {
          aiBtn.classList.remove("is-ai-pressed");
        });

        aiBtn.addEventListener("pointercancel", () => {
          aiBtn.classList.remove("is-ai-pressed");
        });

        aiBtn.addEventListener("click", async (event) => {
          event.preventDefault();
          event.stopPropagation();

          if (aiBusy) return;

          const material = (materialField.querySelector("input")?.value || "").trim();
          const purpose = purposeField.querySelector("select")?.value;
          const assessmentType = typeField.querySelector("select")?.value;
          const question = (item.prompt || "").trim();
          const rubricScale = currentScale;
          const gradeLevel = Number(classRoom.gradeLevel);

          let phase = "Fase tidak diketahui";
          if (gradeLevel === 1 || gradeLevel === 2) {
            phase = "Fase A";
          } else if (gradeLevel === 3 || gradeLevel === 4) {
            phase = "Fase B";
          } else if (gradeLevel === 5 || gradeLevel === 6) {
            phase = "Fase C";
          }

          if (!material) {
            void showInfoModal({
              title: "Materi Belum Diisi",
              message: "Isi materi terlebih dahulu agar AI dapat membuat rubrik yang sesuai.",
              buttonText: "Mengerti",
              tone: "warning"
            });
            return;
          }

          if (!question) {
            void showInfoModal({
              title: "Pertanyaan Kosong",
              message: "Tulis pertanyaan atau instrumen terlebih dahulu.",
              buttonText: "Mengerti",
              tone: "warning"
            });
            return;
          }

          const apiKey = getGeminiApiKey();

          if (!apiKey) {
            aiStatus.textContent = "AI belum dikonfigurasi. Atur Gemini API Key di Pengaturan → AI.";
            void showInfoModal({
              title: "AI Belum Dikonfigurasi",
              message: "AI belum dikonfigurasi. Atur Gemini API Key di Pengaturan → AI.",
              buttonText: "Mengerti",
              tone: "warning"
            });
            return;
          }

          rubricAiDiag = null;
          renderAiDiagnosticBanner(aiDiagContainer, null);

          aiBusy = true;
          aiBtn.classList.add("is-ai-loading");
          aiBtn.textContent = "Membuat Rubrik...";
          aiStatus.textContent = `AI sedang membuat rubrik untuk Pertanyaan ${itemIdx + 1}...`;

          let rubricReqStartedAt = null;
          let rubricResponseReceivedAt = null;
          let rubricLastStage = BATCH_STAGES.CONTEXT_READY;
          let rubricFailureStage = BATCH_STAGES.CONTEXT_READY;
          let rubricMeta = {};
          let rubricRetryTimer = null;

          function clearRubricRetryTimer() {
            if (rubricRetryTimer) {
              clearInterval(rubricRetryTimer);
              rubricRetryTimer = null;
            }
          }

          try {
            const result = await generateRubricWithAI({
              signal: workspaceSignal,
              apiKey,
              gradeLevel,
              phase,
              material,
              purpose,
              assessmentType,
              question,
              rubricScale,
              retryOptions: actions?.aiRetryOptions,
              queueScope: "rubric",
              queueOptions: actions?.aiQueueOptions,
              discoveryOptions: actions?.aiDiscoveryOptions,
              onDiagnosticStage: (stageName, meta = {}) => {
                rubricLastStage = rubricFailureStage;
                rubricFailureStage = stageName;
                rubricMeta = { ...rubricMeta, ...meta };
                if (stageName === "MODEL_DISCOVERY") {
                  clearRubricRetryTimer();
                  aiStatus.textContent = "Memeriksa daftar dan kompatibilitas model Gemini...";
                } else if (stageName === "RATE_LIMIT_COOLDOWN_WAITING") {
                  clearRubricRetryTimer();
                  const targetEndMs = meta?.cooldownUntilMs || (Date.now() + (meta?.cooldownWaitMs || 0));
                  const updateRubricCooldown = () => {
                    const remainingSec = Math.max(0, Math.ceil((targetEndMs - Date.now()) / 1000));
                    aiStatus.textContent = `Masa jeda batas permintaan AI (Retry-After) aktif: menunggu ${remainingSec} detik...`;
                  };
                  updateRubricCooldown();
                  rubricRetryTimer = setInterval(updateRubricCooldown, 1000);
                } else if (stageName === "QUEUE_WAITING") {
                  clearRubricRetryTimer();
                  const posText = meta?.queuePosition && meta?.queueLength
                    ? ` (posisi ${meta.queuePosition} dari ${meta.queueLength})`
                    : "";
                  aiStatus.textContent = `Menunggu giliran antrean AI untuk Pertanyaan ${itemIdx + 1}${posText}...`;
                } else if (stageName === "QUEUE_PACING_WAITING") {
                  clearRubricRetryTimer();
                  const targetEndMs = new Date(meta?.pacingStartedAt || Date.now()).getTime() + (meta?.pacingWaitMs || 0);
                  const updateRubricPacingText = () => {
                    const remainingSec = Math.max(0, Math.ceil((targetEndMs - Date.now()) / 1000));
                    aiStatus.textContent = `Menunggu antrean AI dalam ${remainingSec} detik.`;
                  };
                  updateRubricPacingText();
                  rubricRetryTimer = setInterval(updateRubricPacingText, 1000);
                } else if (stageName === "API_REQUEST_START") {
                  clearRubricRetryTimer();
                  rubricReqStartedAt = new Date().toISOString();
                  if (meta?.attempt > 1) {
                    aiStatus.textContent = `Mencoba ulang membuat rubrik untuk Pertanyaan ${itemIdx + 1} (percobaan ${meta.attempt} dari ${meta.maxAttempts || 4})...`;
                  } else {
                    aiStatus.textContent = `AI sedang membuat rubrik untuk Pertanyaan ${itemIdx + 1}...`;
                  }
                } else if (stageName === "API_RETRY_WAITING") {
                  clearRubricRetryTimer();
                  const targetEndMs = new Date(meta?.retryStartedAt || Date.now()).getTime() + (meta?.waitMs || 0);
                  const reasonText = meta?.reasonText || getRetryReasonText(meta?.httpStatus);
                  const retryAttempt = meta?.retryAttempt || 1;
                  const maxRetries = meta?.maxRetries || 3;
                  const updateRubricRetryText = () => {
                    const remainingSec = Math.max(0, Math.ceil((targetEndMs - Date.now()) / 1000));
                    aiStatus.textContent = `${reasonText} Percobaan ulang ${retryAttempt} dari ${maxRetries} dalam ${remainingSec} detik.`;
                  };
                  updateRubricRetryText();
                  rubricRetryTimer = setInterval(updateRubricRetryText, 1000);
                } else if (stageName === "API_RESPONSE_RECEIVED") {
                  clearRubricRetryTimer();
                  rubricResponseReceivedAt = new Date().toISOString();
                }
              }
            });
            clearRubricRetryTimer();

            if (result && Array.isArray(result.rubricLevels)) {
              item.rubricLevels = result.rubricLevels.map((level) => ({
                level: Number(level.level),
                label: level.label || `Level ${level.level}`,
                desc: level.desc
              }));
              aiStatus.textContent = `Rubrik Pertanyaan ${itemIdx + 1} berhasil dibuat. Silakan periksa dan edit jika diperlukan.`;
              renderItems();
            }
          } catch (err) {
            clearRubricRetryTimer();
            if (workspaceSignal?.aborted) return;
            console.error("[AI RUBRIC GENERATION ERROR]", err);
            rubricAiDiag = buildAiDiagnosticSnapshot({
              feature: "Pembuatan Rubrik AI",
              stage: rubricFailureStage,
              lastCompletedStage: rubricLastStage,
              failureStage: rubricFailureStage,
              error: err,
              requestStartedAt: rubricReqStartedAt,
              responseReceivedAt: rubricResponseReceivedAt,
              elapsedMs: err?.totalElapsedMs ?? err?.elapsedMs ?? rubricMeta.elapsedMs ?? null,
              requestBytes: rubricMeta.requestBytes ?? null,
              requestChars: rubricMeta.requestChars ?? null,
              queueStatus: rubricMeta.queueStatus ?? err?.queueStatus ?? null,
              pacingMs: rubricMeta.pacingMs ?? err?.pacingMs ?? null,
              pacingWaitMs: rubricMeta.pacingWaitMs ?? null,
              requestedModel: rubricMeta.requestedModel ?? err?.requestedModel ?? null,
              actualModel: err?.actualModel ?? rubricMeta.actualModel ?? rubricMeta.apiModel ?? null,
              modelSelectionMode: rubricMeta.modelSelectionMode ?? err?.modelSelectionMode ?? null,
              modelSwitchReason: err?.modelSwitchReason ?? rubricMeta.modelSwitchReason ?? null
            });
            renderAiDiagnosticBanner(aiDiagContainer, rubricAiDiag);

            const friendlyMsg = getFriendlyErrorMessage(
              rubricAiDiag.errorCode,
              rubricAiDiag.errorMessage,
              rubricAiDiag.httpStatus,
              rubricAiDiag.googleStatus,
              rubricAiDiag.googleMessage,
              {
                retryAfterSeconds: rubricAiDiag.retryAfterSeconds ?? null,
                isQuotaExhausted: Boolean(rubricAiDiag.isQuotaExhausted),
                rateLimitCategory: rubricAiDiag.rateLimitCategory || null
              }
            );
            aiStatus.textContent = `AI gagal: ${friendlyMsg}`;

            if (err?.isApiKeyError || err?.code === "AUTH_ERROR") {
              void showInfoModal({
                title: "API Key AI Tidak Valid",
                message: friendlyMsg,
                buttonText: "Mengerti",
                tone: "danger"
              });
            } else {
              void showInfoModal({
                title: "Pembuatan Rubrik AI Gagal",
                message: `${friendlyMsg}\n\nGunakan tombol "Salin Diagnostik AI" pada panel AI Pembuat Rubrik untuk analisis teknis.`,
                buttonText: "Mengerti",
                tone: "warning"
              });
            }
          } finally {
            clearRubricRetryTimer();
            aiBusy = false;
            aiBtn.classList.remove("is-ai-loading");
            aiBtn.textContent = "✨ Generate Rubrik AI";
          }
        });
        itemCard.append(aiBtn);

        // Rubric fields
        const rubricHeader = createElement("div", "mt-2 pt-2 border-t border-slate-100 dark:border-slate-800");
        rubricHeader.append(
          createElement("span", "font-medium text-xs text-subtle", `Kriteria Rubrik (Skala ${currentScale}):`)
        );
        itemCard.append(rubricHeader);

        const rubricWrap = createElement("div", "space-y-2 mt-1");
        item.rubricLevels.forEach((levelObj) => {
          const lvlField = createElement("div", "field text-xs");
          const lvlLabel = createElement("span", "font-semibold text-slate-700 dark:text-slate-300", `Rubrik ${levelObj.level}`);
          const lvlTextarea = document.createElement("textarea");
          lvlTextarea.className = "input-text text-xs";
          lvlTextarea.rows = 2;
          lvlTextarea.value = levelObj.desc || "";
          lvlTextarea.placeholder = `Deskripsi level ${levelObj.level}...`;
          lvlTextarea.addEventListener("input", (e) => {
            levelObj.desc = e.target.value;
          });
          lvlField.append(lvlLabel, lvlTextarea);
          rubricWrap.append(lvlField);
        });
        itemCard.append(rubricWrap);

        itemsListEl.append(itemCard);
      });
    }

    renderItems();

    const addItemBtn = createElement("button", "btn-tool mt-2");
    addItemBtn.type = "button";
    addItemBtn.append(ICONS.plus(14), document.createTextNode(" Tambah Pertanyaan"));
    addItemBtn.addEventListener("click", () => {
      isCreateDirty = true;
      itemsData.push({
        prompt: "",
        rubricLevels: getDefaultRubricLevels(currentScale)
      });
      renderItems();
    });
    itemsSection.append(addItemBtn);

    form.append(itemsSection);

    const scaleSelectEl = scaleField.querySelector("select");
    if (scaleSelectEl) {
      scaleSelectEl.addEventListener("change", (e) => {
        const newScale = Number(e.target.value) || 5;
        currentScale = newScale;
        itemsData.forEach((item) => {
          const prevLevels = item.rubricLevels || [];
          const defaultNewLevels = getDefaultRubricLevels(newScale);
          item.rubricLevels = defaultNewLevels.map((defLvl, idx) => {
            const existing = prevLevels[idx];
            return {
              level: defLvl.level,
              label: defLvl.label,
              desc: existing && existing.desc ? existing.desc : defLvl.desc
            };
          });
        });
        renderItems();
      });
    }

    // Action buttons
    const btnRow = createElement("div", "modal-btn-row mt-6");
    const submitBtn = createElement("button", "primary-action", "Simpan Asesmen");
    submitBtn.type = "submit";

    const cancelBtn = createElement("button", "btn-tool", "Batal");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => {
      navigateBackToClassDetail();
    });

    btnRow.append(submitBtn, cancelBtn);
    form.append(btnRow);

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const payload = formToObject(form);
      const name = (payload.name || "").trim();
      const material = (payload.material || "").trim();
      const purpose = payload.purpose || "formative";
      const assessmentType = payload.assessmentType || "practice";

      if (!name) {
        window.alert("Nama Asesmen harus diisi.");
        return;
      }
      if (!material) {
        window.alert("Materi harus diisi.");
        return;
      }
      if (itemsData.length === 0) {
        window.alert("Minimal satu butir pertanyaan harus ada.");
        return;
      }

      for (let i = 0; i < itemsData.length; i++) {
        const item = itemsData[i];
        if (!item.prompt || !item.prompt.trim()) {
          window.alert(`Pertanyaan pada butir ${i + 1} tidak boleh kosong.`);
          return;
        }
        for (let j = 0; j < item.rubricLevels.length; j++) {
          const lvl = item.rubricLevels[j];
          if (!lvl.desc || !lvl.desc.trim()) {
            window.alert(`Deskripsi Rubrik ${lvl.level} pada Pertanyaan ${i + 1} tidak boleh kosong.`);
            return;
          }
        }
      }

      const definitionPayload = {
        name,
        category: "pengetahuan",
        purpose,
        assessmentType,
        method: "rubric",
        materials: [material],
        rubricScale: currentScale,
        rubricLevels: [],
        questions: itemsData.map((it) => it.prompt.trim()),
        items: itemsData.map((it) => ({
          prompt: it.prompt.trim(),
          rubricScale: currentScale,
          rubricLevels: it.rubricLevels.map((l) => ({
            level: Number(l.level),
            label: l.label || `Level ${l.level}`,
            desc: l.desc.trim()
          }))
        }))
      };

      const today = new Date().toISOString().slice(0, 10);
      if (actions?.createClassAssessment) {
        const result = await actions.createClassAssessment(definitionPayload, {
          classId: classRoom.id,
          date: today,
          title: definitionPayload.name,
          purpose: definitionPayload.purpose,
          materials: definitionPayload.materials,
          questions: definitionPayload.questions,
          rubricSnapshot: { scale: currentScale || 5, levels: [] }
        });
        if (!result?.success) return;
        isCreateDirty = false;
        unregisterDirtyGuard();
        navigateBackToClassDetail("assessments", true);
        return;
      }

      let createdDef = actions?.createAssessmentDefinition
        ? actions.createAssessmentDefinition(definitionPayload)
        : null;
      if (createdDef?.then) createdDef = await createdDef;

      if (actions?.createAssessmentDefinition && !createdDef) {
        return;
      }

      const defToUse = createdDef || {
        id: "",
        name: definitionPayload.name,
        purpose: definitionPayload.purpose,
        materials: definitionPayload.materials,
        questions: definitionPayload.questions,
        instructions: "",
        items: definitionPayload.items,
        rubricScale: definitionPayload.rubricScale
      };

      if (actions?.createAssessmentSession) {
        let createdSess = actions.createAssessmentSession({
          classId: classRoom.id,
          definitionId: defToUse.id,
          date: today,
          title: defToUse.name,
          purpose: defToUse.purpose,
          materials: defToUse.materials,
          questions: defToUse.questions,
          instructions: defToUse.instructions || "",
          itemsSnapshot: defToUse.items,
          rubricSnapshot: {
            scale: defToUse.rubricScale || currentScale || 5,
            levels: []
          }
        });
        if (createdSess?.then) createdSess = await createdSess;
        if (!createdSess) {
          return;
        }
      }

      isCreateDirty = false;
      unregisterDirtyGuard();
      navigateBackToClassDetail("assessments", true);
    });

    container.append(form);
  }

  function renderScoringWorkflowView(classId, assessSessId) {
    const classRoom = (state.classes || []).find((c) => c.id === classId);
    const as = (state.assessmentSessions || []).find((s) => s.id === assessSessId);
    if (!classRoom || !as) {
      classUi.activeAssessmentSessionId = null;
      classUi.mode = "detail";
      render();
      return;
    }

    const classStudents = (state.students || []).filter((s) => s.classId === classRoom.id);
    const def = (state.assessmentDefinitions || []).find((d) => d.id === as.definitionId);

    const backBtn = createElement("button", "btn-back-nav");
    backBtn.type = "button";
    backBtn.append(document.createTextNode(`← Kembali ke Asesmen ${classRoom.name}`));
    backBtn.addEventListener("click", () => {
      navigateBackFromScoring();
    });
    container.append(backBtn);

    const purposeMap = {
      pretest: "Pretest / Asesmen Awal",
      formative: "Harian / Formatif",
      posttest: "Posttest",
      summative: "Sumatif Materi",
      midterm: "UTS / STS",
      final: "UAS / SAS"
    };

    const typeMap = {
      written: "Tes Tertulis",
      oral: "Tes Lisan",
      practice: "Praktik",
      observation: "Observasi"
    };

    const header = createElement("header", "screen-header-row");
    const titleGroup = createElement("div");
    const eyebrow = createElement("p", "eyebrow");
    eyebrow.append(ICONS.target(15), document.createTextNode(" Penilaian Asesmen Terfokus"));
    titleGroup.append(
      eyebrow,
      createElement("h1", "screen-title", as.title),
      createElement(
        "p",
        "screen-copy",
        `${purposeMap[as.purpose] || as.purpose} • ${typeMap[def?.assessmentType] || "Praktik"} • Kelas ${classRoom.name}${as.materials?.length ? ` • Materi: ${as.materials.join(", ")}` : ""}`
      )
    );
    header.append(titleGroup);
    container.append(header);

    // Reference box if questions or instructions exist
    const hasQuestions = Array.isArray(as.questions) && as.questions.length > 0;
    const hasInstructions = Boolean(as.instructions);

    if (hasQuestions || hasInstructions) {
      const refDisclosure = createElement("details", "scoring-reference-disclosure");
      const refSummary = createElement("summary", "scoring-reference-summary", "Panduan Asesmen ▾");

      const refBox = createElement("div", "scoring-reference-box mt-2");
      if (hasInstructions) {
        refBox.append(
          createElement("div", "scoring-reference-title", "📋 Panduan / Instruksi Gerak:"),
          createElement("p", "screen-copy mb-2", as.instructions)
        );
      }
      if (hasQuestions) {
        refBox.append(createElement("div", "scoring-reference-title", "❓ Butir Pertanyaan / Instrumen:"));
        const qList = createElement("div", "scoring-questions-list");
        as.questions.forEach((q, idx) => {
          qList.append(createElement("div", "scoring-question-item", `${idx + 1}. ${q}`));
        });
        refBox.append(qList);
      }
      refDisclosure.append(refSummary, refBox);
      container.append(refDisclosure);
    }

    if (classStudents.length === 0) {
      const emptyCard = createElement("div", "empty-state-card");
      emptyCard.append(
        createElement("p", "empty-copy", "Belum ada siswa di kelas ini."),
        createElement("p", "screen-copy", "Tambahkan siswa terlebih dahulu sebelum melakukan penilaian.")
      );
      container.append(emptyCard);
      return;
    }

    // Clamp active student index
    if (classUi.activeAssessmentStudentIndex < 0) classUi.activeAssessmentStudentIndex = 0;
    if (classUi.activeAssessmentStudentIndex >= classStudents.length) classUi.activeAssessmentStudentIndex = classStudents.length - 1;

    const currentStudent = classStudents[classUi.activeAssessmentStudentIndex];

    // Stepper & Jump Bar
    const stepperBar = createElement("div", "student-stepper-bar");

    const isStudentComplete = (studentId) => {
      const res = (state.assessmentResults || []).find(
        (r) => r.assessmentSessionId === as.id && r.studentId === studentId
      );
      if (!res) return false;
      const items = Array.isArray(as.itemsSnapshot) ? as.itemsSnapshot : [];
      if (items.length > 0) {
        const itemResList = Array.isArray(res.itemResults) ? res.itemResults : [];
        return items.every((it) => {
          const match = itemResList.find((ir) => ir.itemId === it.id);
          return match && match.rubricLevel !== undefined && match.rubricLevel !== null && !Number.isNaN(Number(match.rubricLevel));
        });
      }
      return res.value !== "" && res.value !== undefined && res.value !== null;
    };

    const jumpPills = createElement("div", "student-jump-pills");
    classStudents.forEach((st, idx) => {
      const hasScore = isStudentComplete(st.id);
      const pill = createElement(
        "button",
        `student-jump-pill ${idx === classUi.activeAssessmentStudentIndex ? "is-active" : ""} ${hasScore ? "is-scored" : ""}`,
        hasScore ? `✓ ${idx + 1}` : `${idx + 1}`
      );
      pill.type = "button";
      pill.title = `${st.name} (${hasScore ? "Sudah dinilai" : "Belum dinilai"})`;
      pill.addEventListener("click", () => {
        classUi.activeAssessmentStudentIndex = idx;
        classUi.activeAssessmentItemIndex = 0;
        classUi.completedStudentId = null;
        render();
      });
      jumpPills.append(pill);
    });
    stepperBar.append(jumpPills);
    container.append(stepperBar);

    // Current Student Result for this assessmentSessionId
    const currentResult = (state.assessmentResults || []).find(
      (r) => r.assessmentSessionId === as.id && r.studentId === currentStudent.id
    );

    // Main Focus Card
    const focusCard = createElement("div", "scoring-focus-card");

    // Student Header
    const studentHeader = createElement("div", "scoring-student-header");
    const profileWrap = createElement("div", "scoring-student-profile");
    const avatar = createStudentAvatar(currentStudent, "scoring-student-avatar");
    const nameWrap = createElement("div");
    nameWrap.append(
      createElement("p", "text-xs font-bold text-brand uppercase tracking-wider mb-0.5", `SISWA ${classUi.activeAssessmentStudentIndex + 1} / ${classStudents.length}`),
      createElement("h2", "font-bold text-xl leading-tight text-slate-900 dark:text-slate-100", currentStudent.name),
      createElement("div", "text-subtle text-xs mt-0.5", `NIS ${currentStudent.studentNumber || "-"} • ${currentStudent.gender === "female" ? "Perempuan" : (currentStudent.gender === "male" ? "Laki-laki" : "-")}`)
    );
    profileWrap.append(avatar, nameWrap);

    const assessmentItems = Array.isArray(as.itemsSnapshot) ? as.itemsSnapshot : [];
    const isItemBased = (def?.method === "rubric" || !def?.method) && assessmentItems.length > 0;

    if (isItemBased) {
      if (classUi.activeAssessmentItemIndex < 0) classUi.activeAssessmentItemIndex = 0;
      if (classUi.activeAssessmentItemIndex >= assessmentItems.length) classUi.activeAssessmentItemIndex = assessmentItems.length - 1;

      const currentItem = assessmentItems[classUi.activeAssessmentItemIndex];
      const currentItemResults = Array.isArray(currentResult?.itemResults) ? currentResult.itemResults : [];
      const completedItemCount = assessmentItems.filter((it) => {
        const r = currentItemResults.find((ir) => ir.itemId === it.id);
        return r && r.rubricLevel !== undefined && r.rubricLevel !== null && !Number.isNaN(Number(r.rubricLevel));
      }).length;
      const allItemsComplete = assessmentItems.length > 0 && completedItemCount === assessmentItems.length;

      const scoreBadgeWrap = createElement("div", "text-right flex-shrink-0");
      if (allItemsComplete) {
        const scale = Number(currentItem.rubricScale) || 5;
        const finalScore = currentResult?.numericScore !== null && currentResult?.numericScore !== undefined
          ? currentResult.numericScore
          : (currentResult?.averageRubricScore ? Math.round((currentResult.averageRubricScore / scale) * 100) : 0);

        scoreBadgeWrap.append(
          createElement("span", "assess-score-badge badge-has-score block text-xs font-bold", `${completedItemCount} / ${assessmentItems.length} selesai`),
          createElement("span", "text-xs text-subtle font-medium mt-0.5 block", `Nilai ${finalScore}`)
        );
      } else {
        scoreBadgeWrap.append(
          createElement(
            "span",
            `assess-score-badge ${completedItemCount > 0 ? "badge-has-score" : ""}`,
            completedItemCount > 0 ? `${completedItemCount} / ${assessmentItems.length} selesai` : "Belum dinilai"
          )
        );
      }

      studentHeader.append(profileWrap, scoreBadgeWrap);
      focusCard.append(studentHeader);

      const isStudentShowingCompletion = classUi.completedStudentId === currentStudent.id;

      if (isStudentShowingCompletion) {
        const isLastStudent = classUi.activeAssessmentStudentIndex === classStudents.length - 1;
        const completionPanel = createElement("div", `student-completion-panel ${isLastStudent ? "class-complete" : ""}`);

        const checkIcon = createElement("div", "completion-badge-icon", "✓");
        const titleText = createElement("h3", "completion-title", isLastStudent ? "Penilaian kelas selesai" : `${currentStudent.name} selesai`);

        const scale = Number(currentItem.rubricScale) || 5;
        const finalScore = currentResult?.numericScore !== null && currentResult?.numericScore !== undefined
          ? currentResult.numericScore
          : (currentResult?.averageRubricScore ? Math.round((currentResult.averageRubricScore / scale) * 100) : 0);

        const summaryText = createElement(
          "p",
          "completion-summary",
          isLastStudent
            ? `${classStudents.length} dari ${classStudents.length} siswa telah dinilai`
            : `${assessmentItems.length} dari ${assessmentItems.length} butir telah dinilai • Nilai ${finalScore}`
        );

        completionPanel.append(checkIcon, titleText, summaryText);

        if (!isLastStudent) {
          const nextStudent = classStudents[classUi.activeAssessmentStudentIndex + 1];
          const nextSection = createElement("div", "completion-next-box");
          nextSection.append(
            createElement("p", "text-xs text-subtle font-medium uppercase tracking-wider", "Berikutnya:"),
            createElement("p", "font-bold text-base text-slate-900 dark:text-slate-100 mt-0.5", nextStudent.name)
          );

          const continueBtn = createElement("button", "primary-action completion-continue-btn", `Lanjut ke ${nextStudent.name} →`);
          continueBtn.type = "button";
          continueBtn.addEventListener("click", () => {
            classUi.activeAssessmentStudentIndex++;
            classUi.activeAssessmentItemIndex = 0;
            classUi.completedStudentId = null;
            render();
          });

          const editLinkBtn = createElement("button", "btn-tool text-xs mt-2", `✏ Lihat / Edit Nilai ${currentStudent.name}`);
          editLinkBtn.type = "button";
          editLinkBtn.addEventListener("click", () => {
            classUi.completedStudentId = null;
            classUi.activeAssessmentItemIndex = assessmentItems.length - 1;
            render();
          });

          completionPanel.append(nextSection, continueBtn, editLinkBtn);
        } else {
          const finishBtn = createElement("button", "primary-action completion-continue-btn", "Kembali ke Asesmen");
          finishBtn.type = "button";
          finishBtn.addEventListener("click", () => {
            classUi.completedStudentId = null;
            classUi.activeAssessmentSessionId = null;
            render();
          });

          const editLinkBtn = createElement("button", "btn-tool text-xs mt-2", `✏ Lihat / Edit Nilai ${currentStudent.name}`);
          editLinkBtn.type = "button";
          editLinkBtn.addEventListener("click", () => {
            classUi.completedStudentId = null;
            classUi.activeAssessmentItemIndex = assessmentItems.length - 1;
            render();
          });

          completionPanel.append(finishBtn, editLinkBtn);
        }

        focusCard.append(completionPanel);
      } else {
        const itemFocusCard = createElement("div", "item-focus-card");

        const itemMetaRow = createElement("div", "item-number-header");
        itemMetaRow.append(
          createElement("span", "item-number-tag", "SOAL"),
          createElement("strong", "item-number-value", `${classUi.activeAssessmentItemIndex + 1} / ${assessmentItems.length}`)
        );
        itemFocusCard.append(itemMetaRow);

        const promptText = createElement("p", "item-prompt-text", currentItem.prompt || "Butir Asesmen");
        itemFocusCard.append(promptText);

        const defaultLevels = [
          { level: 1, label: "Perlu Bimbingan", desc: "Belum mengetahui atau belum mampu memberikan jawaban yang sesuai." },
          { level: 2, label: "Mulai Berkembang", desc: "Sudah mencoba menjawab, tetapi jawaban masih belum tepat." },
          { level: 3, label: "Cukup", desc: "Jawaban belum sepenuhnya benar, tetapi sudah masuk pada konteks yang dinilai." },
          { level: 4, label: "Baik", desc: "Mampu memberikan jawaban yang benar secara sederhana." },
          { level: 5, label: "Sangat Baik", desc: "Mampu memberikan jawaban yang benar, tepat, dan jelas." }
        ];

        const levels = Array.isArray(currentItem.rubricLevels) && currentItem.rubricLevels.length > 0
          ? currentItem.rubricLevels
          : defaultLevels.slice(0, Number(currentItem.rubricScale) || 5);

        const existingItemResult = currentItemResults.find((ir) => ir.itemId === currentItem.id);
        const selectedRubricLevel = existingItemResult ? existingItemResult.rubricLevel : null;

        const compactRubricWrap = createElement("div", "compact-rubric-wrap");
        const scoreActionHeader = createElement("p", "score-action-label", "PILIH SKOR");
        const rubricBar = createElement("div", "compact-rubric-bar");

        const helpBox = createElement("div", "compact-rubric-help-box");

        function getHelpTextContent(lvl) {
          if (lvl) {
            return `${lvl.level} — ${lvl.label || `Level ${lvl.level}`}: ${lvl.desc || "Tidak ada deskripsi."}`;
          }
          if (selectedRubricLevel) {
            const selLvl = levels.find((l) => l.level === selectedRubricLevel);
            if (selLvl) {
              return `${selLvl.level} — ${selLvl.label || `Level ${selLvl.level}`}: ${selLvl.desc || ""}`;
            }
          }
          return "Pilih skor 1–5 berdasarkan rubrik penilaian di atas.";
        }

        const helpText = createElement("p", "text-xs text-subtle leading-normal font-medium", getHelpTextContent(null));
        helpBox.append(helpText);

        const noteDisclosure = createElement("details", "item-note-disclosure");
        const noteSummary = createElement("summary", "item-note-summary", "+ Tambah Catatan");

        if (existingItemResult?.note) {
          noteDisclosure.open = true;
          noteSummary.textContent = "📝 Catatan Observasi";
        }

        const itemNoteInput = document.createElement("input");
        itemNoteInput.type = "text";
        itemNoteInput.className = "input-text text-xs mt-2";
        itemNoteInput.placeholder = "Catatan observasi untuk butir pertanyaan ini...";
        itemNoteInput.value = existingItemResult?.note || "";

        noteDisclosure.append(noteSummary, itemNoteInput);

        levels.forEach((lvl) => {
          const isSelected = selectedRubricLevel === lvl.level;
          const rBtn = createElement(
            "button",
            `compact-rubric-btn level-${lvl.level} ${isSelected ? "is-selected" : ""}`
          );
          rBtn.type = "button";
          if (lvl.desc) rBtn.title = lvl.desc;

          rBtn.append(
            createElement("span", "compact-rubric-num", String(lvl.level)),
            createElement("span", "compact-rubric-short-label", lvl.label || `Level ${lvl.level}`)
          );

          rBtn.addEventListener("mouseenter", () => {
            helpText.textContent = getHelpTextContent(lvl);
          });
          rBtn.addEventListener("mouseleave", () => {
            helpText.textContent = getHelpTextContent(null);
          });

          rBtn.addEventListener("click", async () => {
            const chosenLevel = Number(lvl.level);
            const noteVal = itemNoteInput.value.trim();

            const nextItemResults = [...currentItemResults];
            const existingIdx = nextItemResults.findIndex((ir) => ir.itemId === currentItem.id);
            const itemPayload = {
              itemId: currentItem.id,
              rubricLevel: chosenLevel,
              note: noteVal
            };
            if (existingIdx >= 0) {
              nextItemResults[existingIdx] = itemPayload;
            } else {
              nextItemResults.push(itemPayload);
            }

            const validResults = nextItemResults.filter(
              (ir) => ir.rubricLevel !== undefined && ir.rubricLevel !== null && !Number.isNaN(Number(ir.rubricLevel))
            );

            const sum = validResults.reduce((acc, curr) => acc + Number(curr.rubricLevel), 0);
            const avg = validResults.length > 0 ? Math.round((sum / validResults.length) * 100) / 100 : null;

            const isAllComplete = assessmentItems.length > 0 && assessmentItems.every((it) =>
              nextItemResults.some((ir) => ir.itemId === it.id && ir.rubricLevel !== undefined && ir.rubricLevel !== null && !Number.isNaN(Number(ir.rubricLevel)))
            );

            const scale = Number(currentItem.rubricScale) || 5;
            const numericScore = isAllComplete && avg !== null
              ? Math.round((avg / scale) * 100)
              : null;

            const formattedValue = isAllComplete
              ? `Nilai ${numericScore}`
              : `${validResults.length}/${assessmentItems.length} butir`;

            const currentItemIdx = classUi.activeAssessmentItemIndex;
            const isLastItem = currentItemIdx === assessmentItems.length - 1;

            if (actions?.saveAssessmentResult) {
              if (classUi.assessmentSavePending) return;
              let saveRes = actions.saveAssessmentResult({
                assessmentSessionId: as.id,
                definitionId: as.definitionId || "",
                studentId: currentStudent.id,
                itemResults: nextItemResults,
                expectedItemResults: currentResult?.itemResults || [],
                averageRubricScore: avg,
                numericScore,
                value: isAllComplete ? String(numericScore) : "",
                numericValue: isAllComplete ? numericScore : null,
                formattedValue
              });
              const pending = Boolean(saveRes?.then);
              if (pending) {
                classUi.assessmentSavePending = true;
                try {
                  saveRes = await saveRes;
                } finally {
                  classUi.assessmentSavePending = false;
                }
                if (classUi.activeAssessmentSessionId !== as.id) return;
              }
              if (saveRes && saveRes.success === false) {
                return;
              }
              if (isLastItem) {
                classUi.completedStudentId = currentStudent.id;
              } else {
                classUi.activeAssessmentItemIndex++;
                classUi.completedStudentId = null;
                showToast(`✓ Butir ${currentItemIdx + 1} tersimpan • lanjut ke Butir ${currentItemIdx + 2}`, 1800);
              }
              if (pending) actions.requestAppRender?.();
            } else {
              if (isLastItem) {
                classUi.completedStudentId = currentStudent.id;
              } else {
                classUi.activeAssessmentItemIndex++;
                classUi.completedStudentId = null;
              }
            }
          });

          rubricBar.append(rBtn);
        });

        compactRubricWrap.append(scoreActionHeader, rubricBar, helpBox);
        itemFocusCard.append(compactRubricWrap, noteDisclosure);
        focusCard.append(itemFocusCard);

        // Bottom Prev / Next Nav for items
        const navButtons = createElement("div", "scoring-nav-buttons mt-4 flex items-center justify-between");
        const prevItemBtn = createElement("button", "btn-tool", "← Pertanyaan Sebelumnya");
        prevItemBtn.type = "button";
        prevItemBtn.disabled = classUi.activeAssessmentItemIndex === 0;
        prevItemBtn.addEventListener("click", () => {
          if (classUi.activeAssessmentItemIndex > 0) {
            classUi.activeAssessmentItemIndex--;
            classUi.completedStudentId = null;
            render();
          }
        });

        const nextItemBtn = createElement("button", "btn-tool", "Pertanyaan Berikutnya →");
        nextItemBtn.type = "button";
        nextItemBtn.disabled = classUi.activeAssessmentItemIndex === assessmentItems.length - 1;
        nextItemBtn.addEventListener("click", () => {
          if (classUi.activeAssessmentItemIndex < assessmentItems.length - 1) {
            classUi.activeAssessmentItemIndex++;
            classUi.completedStudentId = null;
            render();
          }
        });

        navButtons.append(prevItemBtn, nextItemBtn);
        focusCard.append(navButtons);
      }
    } else {
      // Legacy Scoring Controls
      const scoreBadge = createElement(
        "span",
        `assess-score-badge ${currentResult?.value ? "badge-has-score" : ""}`,
        currentResult?.formattedValue || "Belum dinilai"
      );
      studentHeader.append(profileWrap, scoreBadge);
      focusCard.append(studentHeader);

      const noteField = createElement("label", "field");
      noteField.append(createElement("span", "field-label", "Catatan Evaluasi Guru (Opsional)"));
      const noteInput = document.createElement("input");
      noteInput.type = "text";
      noteInput.className = "input-text";
      noteInput.placeholder = "Catatan evaluasi khusus...";
      if (currentResult?.note) {
        noteInput.value = currentResult.note;
      }
      noteField.append(noteInput);

      const method = def?.method || "rubric";
      if (method === "rubric") {
        const defaultRubricLevels = [
          { level: 1, label: "Belum Berkembang", desc: "Belum menunjukkan kemampuan yang dinilai dan masih memerlukan bimbingan penuh." },
          { level: 2, label: "Mulai Berkembang", desc: "Mulai menunjukkan kemampuan tetapi masih memerlukan banyak arahan atau bantuan." },
          { level: 3, label: "Cukup Berkembang", desc: "Mampu menunjukkan kemampuan utama dengan cukup baik, meskipun belum konsisten." },
          { level: 4, label: "Berkembang Baik", desc: "Mampu menunjukkan kemampuan dengan baik dan relatif mandiri." },
          { level: 5, label: "Berkembang Sangat Baik", desc: "Mampu menunjukkan kemampuan dengan sangat baik, mandiri, dan konsisten." }
        ];

        const levels = as.rubricSnapshot?.levels?.length > 0
          ? as.rubricSnapshot.levels
          : (def?.rubricLevels?.length > 0 ? def.rubricLevels : defaultRubricLevels);

        const rubricGrid = createElement("div", "scoring-rubric-grid");

        levels.forEach((lvl) => {
          const isSelected = currentResult?.rubricLevel === lvl.level;
          const rBtn = createElement(
            "button",
            `scoring-rubric-btn level-${lvl.level} ${isSelected ? "is-selected" : ""}`
          );
          rBtn.type = "button";
          if (lvl.desc) rBtn.title = lvl.desc;

          rBtn.append(
            createElement("span", "scoring-rubric-num", String(lvl.level)),
            createElement("span", "scoring-rubric-label", lvl.label)
          );

          rBtn.addEventListener("click", async () => {
            if (actions?.saveAssessmentResult) {
              if (classUi.assessmentSavePending) return;
              let saveRes = actions.saveAssessmentResult({
                assessmentSessionId: as.id,
                definitionId: as.definitionId || "",
                studentId: currentStudent.id,
                value: String(lvl.level),
                numericValue: lvl.level,
                rubricLevel: lvl.level,
                formattedValue: `Skala ${lvl.level} (${lvl.label})`,
                ...(noteInput.value.trim() !== (currentResult?.note || "") && { note: noteInput.value.trim() })
              }, undefined, {
                value: currentResult?.value,
                numericValue: currentResult?.numericValue,
                rubricLevel: currentResult?.rubricLevel,
                ...(noteInput.value.trim() !== (currentResult?.note || "") && { note: currentResult?.note })
              });
              const pending = Boolean(saveRes?.then);
              if (pending) {
                classUi.assessmentSavePending = true;
                try {
                  saveRes = await saveRes;
                } finally {
                  classUi.assessmentSavePending = false;
                }
                if (classUi.activeAssessmentSessionId !== as.id) return;
              }
              if (saveRes && saveRes.success === false) {
                return;
              }
              if (classUi.activeAssessmentStudentIndex < classStudents.length - 1) {
                classUi.activeAssessmentStudentIndex++;
              }
              showToast("✓ Nilai tersimpan", 1800);
              if (pending) actions.requestAppRender?.();
            } else if (classUi.activeAssessmentStudentIndex < classStudents.length - 1) {
              classUi.activeAssessmentStudentIndex++;
            }
          });

          rubricGrid.append(rBtn);
        });

        const rubricInstruction = createElement(
          "p",
          "text-xs text-subtle font-medium mt-3 mb-1",
          "Ketuk nilai untuk menyimpan dan lanjut otomatis."
        );
        focusCard.append(rubricInstruction, rubricGrid);
      } else {
        const numRow = createElement("div", "assess-num-row");
        const valInput = document.createElement("input");
        valInput.type = "number";
        valInput.step = method === "stopwatch" ? "0.01" : "1";
        valInput.className = "assess-num-input";
        valInput.placeholder = `Nilai (${def?.unit || ""})`;
        if (currentResult?.value !== undefined && currentResult?.value !== null) {
          valInput.value = currentResult.value;
        }

        const saveBtn = createElement("button", "primary-action compact-action", "Simpan Nilai");
        saveBtn.type = "button";
        saveBtn.addEventListener("click", async () => {
          const val = valInput.value.trim();
          if (!val) return;
          const num = parseFloat(val);
          if (actions?.saveAssessmentResult) {
            if (classUi.assessmentSavePending) return;
            let saveRes = actions.saveAssessmentResult({
              assessmentSessionId: as.id,
              definitionId: as.definitionId || "",
              studentId: currentStudent.id,
              value: val,
              numericValue: isNaN(num) ? null : num,
              formattedValue: `${val} ${def?.unit || ""}`.trim(),
              ...(noteInput.value.trim() !== (currentResult?.note || "") && { note: noteInput.value.trim() })
            }, undefined, {
              value: currentResult?.value,
              numericValue: currentResult?.numericValue,
              rubricLevel: currentResult?.rubricLevel,
              ...(noteInput.value.trim() !== (currentResult?.note || "") && { note: currentResult?.note })
            });
            const pending = Boolean(saveRes?.then);
            if (pending) {
              classUi.assessmentSavePending = true;
              try {
                saveRes = await saveRes;
              } finally {
                classUi.assessmentSavePending = false;
              }
              if (classUi.activeAssessmentSessionId !== as.id) return;
            }
            if (saveRes && saveRes.success === false) {
              return;
            }
            if (classUi.activeAssessmentStudentIndex < classStudents.length - 1) {
              classUi.activeAssessmentStudentIndex++;
            }
            showToast("✓ Nilai tersimpan", 1800);
            if (pending) actions.requestAppRender?.();
          } else if (classUi.activeAssessmentStudentIndex < classStudents.length - 1) {
            classUi.activeAssessmentStudentIndex++;
          }
        });

        numRow.append(valInput, saveBtn);
        focusCard.append(numRow);
      }

      focusCard.append(noteField);

      // Bottom Prev / Next Nav for Students
      const navButtons = createElement("div", "scoring-nav-buttons");
      const prevBtn = createElement("button", "btn-tool", "← Siswa Sebelumnya");
      prevBtn.type = "button";
      prevBtn.disabled = classUi.activeAssessmentStudentIndex === 0;
      prevBtn.addEventListener("click", () => {
        if (classUi.activeAssessmentStudentIndex > 0) {
          classUi.activeAssessmentStudentIndex--;
          render();
        }
      });

      const nextBtn = createElement("button", "btn-tool", "Siswa Berikutnya →");
      nextBtn.type = "button";
      nextBtn.disabled = classUi.activeAssessmentStudentIndex === classStudents.length - 1;
      nextBtn.addEventListener("click", () => {
        if (classUi.activeAssessmentStudentIndex < classStudents.length - 1) {
          classUi.activeAssessmentStudentIndex++;
          render();
        }
      });

      navButtons.append(prevBtn, nextBtn);
      focusCard.append(navButtons);
    }

    container.append(focusCard);
  }

  render();
  return screen;
}

function createPillStat(label, value, icon) {
  const pill = createElement("div", "class-pill-stat");
  if (icon) pill.append(icon);
  pill.append(createElement("strong", "", String(value)));
  pill.append(createElement("span", "", label));
  return pill;
}

export function buildSelectedReportContext({
  student,
  classRoom,
  assessmentSelections = [],
  growthSelections = [],
  observationSelections = [],
  allGrowthRecords = [],
  scoringConfig = null,
  reportDetails = null
}) {
  const rawGrade = classRoom?.grade;
  const gradeNumber =
    rawGrade !== "" &&
    rawGrade !== null &&
    rawGrade !== undefined
      ? Number(rawGrade)
      : null;

  const hasAssessments = (assessmentSelections || []).length > 0;
  const hasObservations = (observationSelections || []).length > 0;
  const hasGrowth = (growthSelections || []).length > 0;

  const selectedSections = {
    learning: hasAssessments,
    understanding: hasAssessments,
    attitude: hasObservations,
    growth: hasGrowth
  };

  let normalizedGender = null;
  const rawGender = typeof student?.gender === "string" ? student.gender.trim().toLowerCase() : "";
  if (rawGender === "male" || rawGender === "female") {
    normalizedGender = rawGender;
  }

  const studentData = {
    id: student?.id || "",
    name: student?.name || "",
    studentNumber: student?.studentNumber || "",
    gender: normalizedGender,
    birthDate: student?.birthDate || "",
    gradeLevel:
      gradeNumber !== null && Number.isFinite(gradeNumber)
        ? gradeNumber
        : null,
    className: classRoom?.name || ""
  };

  const assessments = hasAssessments
    ? (assessmentSelections || []).map(({ result, assessmentSession: sess, definition: def }) => {
        const isComplete = result?.numericScore !== null && result?.numericScore !== undefined;
        
        const items = (sess?.itemsSnapshot || []).map((item) => {
          const itemResult = (result?.itemResults || []).find((ir) => ir.itemId === item.id);
          const hasRating =
            itemResult?.rubricLevel !== null &&
            itemResult?.rubricLevel !== undefined &&
            !Number.isNaN(Number(itemResult.rubricLevel));

          let rubricLevel = null;
          let rubricLabel = "";
          let rubricDescription = "";
          let teacherNote = itemResult?.note || "";

          if (hasRating) {
            rubricLevel = Number(itemResult.rubricLevel);
            const matchedLevel = (item.rubricLevels || []).find(
              (lvl) => Number(lvl.level) === rubricLevel
            );
            rubricLabel = matchedLevel?.label || `Level ${rubricLevel}`;
            rubricDescription = matchedLevel?.desc || "";
          }

          const itemRubricLevels = Array.isArray(item.rubricLevels)
            ? item.rubricLevels.map((lvl) => ({
                level: Number(lvl.level),
                label: lvl.label || `Level ${lvl.level}`,
                description: lvl.desc || lvl.description || ""
              }))
            : [];

          return {
            itemId: item.id || "",
            prompt: item.prompt || item.title || item.question || "",
            rubricScale: Number(item.rubricScale) || 5,
            rubricLevel,
            rubricLabel,
            rubricDescription,
            teacherNote,
            rubricLevels: itemRubricLevels
          };
        });

        return {
          assessmentSessionId: sess?.id || "",
          title: sess?.title || "",
          date: sess?.date || result?.recordedAt || "",
          purpose: sess?.purpose || def?.purpose || "",
          materials: Array.isArray(sess?.materials) && sess.materials.length > 0
            ? sess.materials
            : Array.isArray(def?.materials)
              ? def.materials
              : [],
          assessmentType: def?.assessmentType || sess?.assessmentType || "",
          method: def?.method || "",
          numericValue: Number.isFinite(Number(result?.numericValue)) ? Number(result.numericValue) : null,
          maxValue: Number.isFinite(Number(def?.maxValue)) && Number(def.maxValue) > 0 
            ? Number(def.maxValue)
            : (Number.isFinite(Number(result?.maxValue)) && Number(result.maxValue) > 0 ? Number(result.maxValue) : null),
          teacherNote: result?.note || "",
          formattedValue: result?.formattedValue || "",
          numericScore: result?.numericScore !== null && result?.numericScore !== undefined ? Number(result.numericScore) : null,
          averageRubricScore:
            result?.averageRubricScore !== null &&
            result?.averageRubricScore !== undefined &&
            !Number.isNaN(Number(result.averageRubricScore))
              ? Number(result.averageRubricScore)
              : null,
          complete: def?.method === "numeric" 
            ? Number.isFinite(Number(result?.numericValue))
            : isComplete,
          items
        };
      })
    : [];

  const growth = hasGrowth
    ? (growthSelections || []).map((g) => ({
        id: g.id || "",
        date: g.date || "",
        heightCm: g.heightCm ? String(g.heightCm) : "",
        weightKg: g.weightKg ? String(g.weightKg) : "",
        bmi: g.bmi !== undefined && g.bmi !== null ? g.bmi : null,
        note: g.note || ""
      }))
    : [];

  const observations = hasObservations
    ? (observationSelections || []).map((o) => ({
        id: o.id || "",
        recordedAt: o.recordedAt || o.date || "",
        type: o.type || "umum",
        text: o.text || ""
      }))
    : [];

  const growthAnalysis = analyzeGrowth(student, growthSelections, allGrowthRecords);
  const reportScoring = calculateReportScoring({
    assessmentSelections,
    scoringConfig
  });

  return {
    student: studentData,
    reportDetails: { ...reportDetails },
    selectedSections,
    assessments,
    growth,
    observations,
    growthAnalysis,
    growthSummary: growthAnalysis.growthSummary,
    whoReference: growthAnalysis.whoReference,
    reportScoring
  };
}
