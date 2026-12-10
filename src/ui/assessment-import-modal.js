import { ICONS } from "./icons.js";
import { showToast } from "./feedback.js";
import {
  validateAssessmentPackage,
  planAssessmentPackageImport,
  executeAssessmentPackageImport,
  DEDUPE_STATUS
} from "../services/assessment-package-service.js";
import {
  getXLSX,
  parseAssessmentWorkbook,
  downloadAssessmentPackageTemplate
} from "../services/assessment-xlsx-adapter.js";

function createElement(tagName, className, textContent) {
  const element = document.createElement(tagName);
  if (className) element.className = className;
  if (textContent !== undefined && textContent !== null) {
    element.textContent = textContent;
  }
  return element;
}

const PURPOSE_LABELS = {
  pretest: "Pretest / Asesmen Awal",
  formative: "Formatif / Harian",
  posttest: "Posttest",
  summative: "Sumatif Materi",
  midterm: "UTS / STS",
  final: "UAS / SAS"
};

const TYPE_LABELS = {
  written: "Tes Tertulis",
  oral: "Tes Lisan",
  practice: "Praktik",
  observation: "Observasi"
};

let activeImportModal = null;

export function getActiveAssessmentImportContext() {
  if (!activeImportModal || activeImportModal.isClosed()) {
    return null;
  }
  return {
    classId: activeImportModal.classId,
    workspaceId: activeImportModal.workspaceId
  };
}

export function syncAssessmentImportContext() {
  if (!activeImportModal || activeImportModal.isClosed()) {
    return;
  }
  activeImportModal.refreshPlanIfReady();
}

export function closeWorkspaceAssessmentImport() {
  if (activeImportModal) {
    const current = activeImportModal;
    activeImportModal = null;
    current.close({ force: true, reason: "workspace_close" });
  }
  if (typeof document !== "undefined" && document.body?.querySelectorAll) {
    for (const el of document.body.querySelectorAll(".assessment-import-modal-backdrop")) {
      el.remove();
    }
  }
}

/**
 * Mobile-friendly assessment Excel & JSON import modal with file selection,
 * Excel adapter parsing, validation, deduplication analysis, preview cards,
 * download template option, and single-step batch persistence.
 */
export function renderAssessmentImportModal({
  classRoom,
  existingDefinitions = [],
  existingSessions = [],
  getExistingDefinitions,
  getExistingSessions,
  workspaceId = null,
  workspaceSignal = null,
  isWorkspaceActive,
  onImport,
  onClose
}) {
  const modalOverlay = createElement("div", "modal-backdrop assessment-import-modal-backdrop is-active");
  modalOverlay.setAttribute("role", "dialog");
  modalOverlay.setAttribute("aria-modal", "true");
  modalOverlay.setAttribute("aria-label", `Import Asesmen ${classRoom?.name || ""}`.trim());

  const modalContainer = createElement("div", "assessment-import-dialog");

  let parsedPackage = null;
  let validationResult = null;
  let importPlan = null;
  let currentFile = null;
  let isReadingFile = false;
  let isSubmitting = false;
  let saveErrorMessage = null;
  let isClosed = false;
  let activeReader = null;
  let fileReadGeneration = 0;
  let lastPlanSignature = "";
  const previouslyFocused = typeof document !== "undefined" ? document.activeElement || null : null;

  function resolveDefinitions() {
    const defs = typeof getExistingDefinitions === "function"
      ? getExistingDefinitions()
      : existingDefinitions;
    return Array.isArray(defs) ? defs : [];
  }

  function resolveSessions() {
    const sess = typeof getExistingSessions === "function"
      ? getExistingSessions()
      : existingSessions;
    return Array.isArray(sess) ? sess : [];
  }

  function isContextValid() {
    if (isClosed) return false;
    if (workspaceSignal?.aborted) return false;
    if (typeof isWorkspaceActive === "function" && !isWorkspaceActive()) return false;
    return true;
  }

  function computePlanSignature(plan, sessions) {
    if (!plan || !Array.isArray(plan.items)) return "";
    const targetClassId = classRoom?.id || "";
    const classSessionDefs = (sessions || [])
      .filter((s) => s.classId === targetClassId)
      .map((s) => s.definitionId)
      .sort()
      .join(",");
    const planSummary = plan.items
      .map((item) => `${item.index}:${item.classification}:${item.existingDefinition?.id || ""}`)
      .join("|");
    return `${targetClassId}::${classSessionDefs}::${planSummary}`;
  }

  function handleKeyDown(e) {
    if (e?.key === "Escape") {
      if (typeof e.preventDefault === "function") e.preventDefault();
      closeModal({ reason: "escape" });
    }
  }

  function handleWorkspaceAbort() {
    closeModal({ force: true, reason: "workspace_aborted" });
  }

  function closeModal({ force = false, reason = "dismiss" } = {}) {
    if (isClosed) return;
    if (isSubmitting && !force) return;
    isClosed = true;
    fileReadGeneration++;

    if (activeReader) {
      try {
        if (typeof activeReader.abort === "function") activeReader.abort();
      } catch (_) {}
      activeReader = null;
    }

    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("keydown", handleKeyDown);
    }
    if (workspaceSignal && typeof workspaceSignal.removeEventListener === "function") {
      workspaceSignal.removeEventListener("abort", handleWorkspaceAbort);
    }

    if (activeImportModal?.overlay === modalOverlay) {
      activeImportModal = null;
    }

    if (modalOverlay.parentNode && typeof modalOverlay.parentNode.removeChild === "function") {
      modalOverlay.parentNode.removeChild(modalOverlay);
    } else if (typeof modalOverlay.remove === "function") {
      modalOverlay.remove();
    }

    if (previouslyFocused && typeof previouslyFocused.focus === "function") {
      try {
        previouslyFocused.focus();
      } catch (_) {}
    }

    if (typeof onClose === "function") {
      onClose({ reason });
    }
  }

  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("keydown", handleKeyDown);
  }
  if (workspaceSignal && typeof workspaceSignal.addEventListener === "function" && !workspaceSignal.aborted) {
    workspaceSignal.addEventListener("abort", handleWorkspaceAbort, { once: true });
  }

  function resetToFilePicker() {
    if (isSubmitting) return;
    fileReadGeneration++;
    if (activeReader) {
      try {
        if (typeof activeReader.abort === "function") activeReader.abort();
      } catch (_) {}
      activeReader = null;
    }
    isReadingFile = false;
    parsedPackage = null;
    validationResult = null;
    importPlan = null;
    currentFile = null;
    saveErrorMessage = null;
    lastPlanSignature = "";
    renderContent();
  }

  function renderContent() {
    if (isClosed) return;
    modalContainer.replaceChildren();

    // Modal Header
    const header = createElement("div", "assessment-import-header");
    const titleGroup = createElement("div");
    titleGroup.append(
      createElement("h2", "assessment-import-title", "Import Asesmen"),
      createElement("p", "assessment-import-sub", `Pilih file asesmen dari Korwil, sekolah, atau perangkat lain untuk ${classRoom?.name || "kelas"}.`)
    );

    const closeBtn = createElement("button", "assessment-import-close-btn");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "Tutup");
    closeBtn.disabled = isSubmitting;
    closeBtn.append(ICONS.close(20));
    closeBtn.addEventListener("click", () => closeModal({ reason: "close_button" }));

    header.append(titleGroup, closeBtn);
    modalContainer.append(header);

    // Modal Body
    const body = createElement("div", "assessment-import-body");

    if (!parsedPackage && !validationResult) {
      // Step 1: File selection & Template Download
      const introBox = createElement("div", "assessment-import-upload");

      const iconWrap = createElement("div", "assessment-import-upload-icon");
      iconWrap.append(ICONS.book(36));

      const heading = createElement("h3", "assessment-import-upload-title", "Pilih file asesmen PJOK");
      const desc = createElement(
        "p",
        "assessment-import-upload-desc",
        isReadingFile && currentFile
          ? `Sedang membaca dan memvalidasi "${currentFile.name || "file"}"...`
          : "Pilih file paket asesmen berformat Excel (.xlsx) atau JSON (.json) yang diekspor dari aplikasi PJOK."
      );

      const fileInput = document.createElement("input");
      fileInput.type = "file";
      fileInput.accept = ".xlsx,.json,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/json";
      fileInput.style.display = "none";

      const selectBtn = createElement(
        "button",
        "primary-action compact-action assessment-import-select-btn",
        isReadingFile ? "Membaca File..." : "Pilih File"
      );
      selectBtn.type = "button";
      selectBtn.disabled = isReadingFile;
      selectBtn.addEventListener("click", () => fileInput.click());

      fileInput.addEventListener("change", (e) => {
        const file = e.target?.files?.[0];
        if (file) {
          handleFileSelected(file);
        }
        try {
          fileInput.value = "";
        } catch (_) {}
      });

      const noteBox = createElement("div", "assessment-import-format-note");
      noteBox.append(
        createElement("strong", "", "Format tersedia:"),
        createElement("div", "", "• Excel (.xlsx)"),
        createElement("div", "", "• JSON (.json)")
      );

      const templateBtn = createElement("button", "btn-tool compact-action w-full mt-2 flex items-center justify-center gap-2", "Download Template Excel");
      templateBtn.type = "button";
      templateBtn.disabled = isReadingFile;
      templateBtn.append(ICONS.download(16));
      templateBtn.addEventListener("click", () => {
        downloadAssessmentPackageTemplate("Template_Import_Asesmen_PJOK.xlsx");
        showToast("✓ Template Excel berhasil diunduh.");
      });

      introBox.append(iconWrap, heading, desc, fileInput, selectBtn, noteBox, templateBtn);
      body.append(introBox);

      modalContainer.append(body);
      return;
    }

    if (validationResult && !validationResult.valid) {
      // Validation error state
      const errBox = createElement("div", "assessment-import-error");
      const errHeader = createElement("div", "assessment-import-error-title");
      errHeader.append(ICONS.alert(20), createElement("span", "", "Import belum dapat dilanjutkan."));

      const errList = createElement("ul", "assessment-import-error-list");
      (validationResult.errors || []).forEach((err) => {
        let prefix = "";
        if (err.sheet && err.row) {
          prefix = `${err.sheet} baris ${err.row}: `;
        } else if (err.sheet) {
          prefix = `Sheet ${err.sheet}: `;
        } else if (err.assessmentIndex !== undefined && err.itemIndex !== undefined) {
          prefix = `Asesmen ${err.assessmentIndex + 1}, Butir ${err.itemIndex + 1}: `;
        } else if (err.assessmentIndex !== undefined) {
          prefix = `Asesmen ${err.assessmentIndex + 1}: `;
        }
        const li = createElement("li", "", `${prefix}${err.message}`);
        errList.append(li);
      });

      const reselectBtn = createElement("button", "btn-tool compact-action mt-2", "Pilih File Lain");
      reselectBtn.type = "button";
      reselectBtn.addEventListener("click", resetToFilePicker);

      errBox.append(errHeader, errList, reselectBtn);
      body.append(errBox);
      modalContainer.append(body);
      return;
    }

    // Step 2 & 3: Valid package preview
    if (parsedPackage && importPlan) {
      const latestSessions = resolveSessions();
      const pkgSource = parsedPackage.source?.name || "Asesmen PJOK";
      const totalAssessments = parsedPackage.assessments?.length || 0;

      const summaryHeader = createElement("div", "assessment-import-summary");
      const summaryLeft = createElement("div");
      summaryLeft.append(
        createElement("h4", "assessment-import-summary-title", `Paket: ${pkgSource}`),
        createElement("p", "assessment-import-summary-sub", `${totalAssessments} asesmen ditemukan dalam file`)
      );

      const changeFileBtn = createElement("button", "assessment-import-change-file-btn");
      changeFileBtn.type = "button";
      changeFileBtn.textContent = "Ganti File";
      changeFileBtn.disabled = isSubmitting;
      changeFileBtn.addEventListener("click", resetToFilePicker);

      summaryHeader.append(summaryLeft, changeFileBtn);
      body.append(summaryHeader);

      if (saveErrorMessage) {
        const saveErrBox = createElement("div", "assessment-import-error mb-3");
        const saveErrHeader = createElement("div", "assessment-import-error-title");
        saveErrHeader.append(ICONS.alert(18), createElement("span", "", "Gagal menyimpan paket asesmen"));
        const saveErrMsg = createElement("p", "text-sm mt-1", saveErrorMessage);
        saveErrBox.append(saveErrHeader, saveErrMsg);
        body.append(saveErrBox);
      }

      const previewList = createElement("div", "assessment-import-preview-list");

      let importableCount = 0;

      importPlan.items.forEach((item) => {
        const canonical = item.assessment;
        const card = createElement("article", "assessment-import-preview-card");

        // Status badge
        let badgeModifier = "badge-new";
        let badgeText = "Baru";
        let isImportable = true;
        let noteText = "";

        // Check if already in class for EXACT_MATCH
        const alreadyInClass = item.classification === DEDUPE_STATUS.EXACT_MATCH &&
          latestSessions.some((s) => s.classId === classRoom?.id && s.definitionId === item.existingDefinition?.id);

        if (item.classification === DEDUPE_STATUS.NEW) {
          badgeModifier = "badge-new";
          badgeText = "Baru";
          importableCount++;
        } else if (item.classification === DEDUPE_STATUS.NEW_VERSION) {
          badgeModifier = "badge-new-version";
          badgeText = "Versi baru";
          importableCount++;
        } else if (item.classification === DEDUPE_STATUS.EXACT_MATCH) {
          if (alreadyInClass) {
            badgeModifier = "badge-active";
            badgeText = "Sudah di kelas";
            isImportable = false;
            noteText = "Asesmen ini sudah aktif di kelas ini (dilewati).";
          } else {
            badgeModifier = "badge-master";
            badgeText = "Sudah tersedia (Master)";
            noteText = "Definisi master akan digunakan untuk membuat sesi kelas baru.";
            importableCount++;
          }
        } else if (item.classification === DEDUPE_STATUS.CONFLICT) {
          badgeModifier = "badge-conflict";
          badgeText = "Konflik";
          isImportable = false;
          noteText = "Versi yang sama sudah tersedia, tetapi isi berbeda. Import dibatalkan untuk asesmen ini.";
        }

        const topRow = createElement("div", "assessment-import-card-header");
        const titleText = createElement("h4", "assessment-import-card-title");
        titleText.append(
          isImportable ? createElement("span", "text-success font-bold", "✓ ") : createElement("span", "text-warning font-bold", "• "),
          document.createTextNode(canonical.name || "Asesmen")
        );

        const badge = createElement("span", `assessment-import-badge ${badgeModifier}`, badgeText);
        topRow.append(titleText, badge);

        // Metadata row
        const pLabel = PURPOSE_LABELS[canonical.purpose] || canonical.purpose || "Asesmen";
        const tLabel = TYPE_LABELS[canonical.assessmentType] || canonical.assessmentType || "Praktik";
        const metaLine = createElement("p", "assessment-import-card-meta", `${pLabel} • ${tLabel}`);

        // Materials & items info
        const materialsStr = Array.isArray(canonical.materials) && canonical.materials.length > 0 ? canonical.materials.join(", ") : "Umum";
        const itemsCount = Array.isArray(canonical.items) ? canonical.items.length : 0;
        const scale = canonical.rubricScale || 5;
        const detailLine = createElement("p", "assessment-import-card-detail", `Materi: ${materialsStr} • ${itemsCount} butir • Skala ${scale}`);

        // Source & Version info
        const sourceLine = createElement("p", "assessment-import-card-source", `Sumber: ${pkgSource} • Versi: ${canonical.sourceVersion || "1.0"}`);

        card.append(topRow, metaLine, detailLine, sourceLine);

        if (noteText) {
          const noteEl = createElement("p", `assessment-import-card-note ${item.classification === DEDUPE_STATUS.CONFLICT ? "note-conflict" : ""}`, noteText);
          card.append(noteEl);
        }

        previewList.append(card);
      });

      body.append(previewList);
      modalContainer.append(body);

      // Modal Footer Actions
      const footer = createElement("div", "assessment-import-footer");
      const cancelBtn = createElement("button", "btn-tool compact-action assessment-import-btn-cancel", "Batal");
      cancelBtn.type = "button";
      cancelBtn.disabled = isSubmitting;
      cancelBtn.addEventListener("click", () => closeModal({ reason: "cancel_button" }));

      const confirmBtn = createElement(
        "button",
        "primary-action compact-action assessment-import-btn-confirm",
        isSubmitting ? "Menyimpan..." : `Import ke Kelas ${classRoom?.name || ""}`
      );
      confirmBtn.type = "button";
      if (importableCount === 0 || isSubmitting) {
        confirmBtn.disabled = true;
        confirmBtn.style.opacity = "0.5";
        confirmBtn.style.cursor = "not-allowed";
      }

      confirmBtn.addEventListener("click", async () => {
        if (confirmBtn.disabled || isSubmitting || isClosed) return;
        if (!isContextValid()) {
          closeModal({ force: true, reason: "workspace_inactive" });
          return;
        }
        if (!classRoom?.id) {
          saveErrorMessage = "Kelas tujuan tidak valid.";
          renderContent();
          return;
        }

        const latestDefs = resolveDefinitions();
        const latestSess = resolveSessions();
        importPlan = planAssessmentPackageImport(parsedPackage, latestDefs);
        lastPlanSignature = computePlanSignature(importPlan, latestSess);

        const result = executeAssessmentPackageImport({
          packageData: parsedPackage,
          targetClassId: classRoom.id,
          existingDefinitions: latestDefs,
          existingSessions: latestSess
        });

        if (!result.success) {
          parsedPackage = null;
          validationResult = result.validation;
          importPlan = null;
          saveErrorMessage = null;
          renderContent();
          return;
        }

        if (result.importedCount === 0 && result.newDefinitions.length === 0) {
          saveErrorMessage = "Tidak ada asesmen baru yang dapat diimpor karena sudah tersedia di kelas ini atau mengalami konflik versi.";
          renderContent();
          return;
        }

        if (onImport) {
          isSubmitting = true;
          saveErrorMessage = null;
          renderContent();
          try {
            let saved = onImport({
              packageData: parsedPackage,
              targetClassId: classRoom.id,
              newDefinitions: result.newDefinitions,
              newSessions: result.newSessions,
              count: result.importedCount,
              results: result.results
            });
            if (saved?.then) saved = await saved;
            if (!isContextValid()) {
              closeModal({ force: true, reason: "workspace_inactive" });
              return;
            }
            if (saved === false || saved === null || saved?.success === false) {
              isSubmitting = false;
              saveErrorMessage = saved?.error?.message || "Gagal menyimpan paket asesmen ke penyimpanan perangkat.";
              const afterDefs = resolveDefinitions();
              const afterSess = resolveSessions();
              importPlan = planAssessmentPackageImport(parsedPackage, afterDefs);
              lastPlanSignature = computePlanSignature(importPlan, afterSess);
              renderContent();
              return;
            }
          } catch (err) {
            if (!isContextValid()) {
              closeModal({ force: true, reason: "workspace_inactive" });
              return;
            }
            isSubmitting = false;
            saveErrorMessage = err?.message || "Terjadi kesalahan saat menyimpan paket asesmen.";
            const afterDefs = resolveDefinitions();
            const afterSess = resolveSessions();
            importPlan = planAssessmentPackageImport(parsedPackage, afterDefs);
            lastPlanSignature = computePlanSignature(importPlan, afterSess);
            renderContent();
            return;
          }
        }

        isSubmitting = false;
        closeModal({ force: true, reason: "imported" });
      });

      footer.append(cancelBtn, confirmBtn);
      modalContainer.append(footer);
    }
  }

  function handleFileSelected(file) {
    if (!isContextValid()) return;
    currentFile = file;
    saveErrorMessage = null;
    parsedPackage = null;
    validationResult = null;
    importPlan = null;
    lastPlanSignature = "";

    const readGen = ++fileReadGeneration;
    if (activeReader) {
      try {
        if (typeof activeReader.abort === "function") activeReader.abort();
      } catch (_) {}
      activeReader = null;
    }

    const filename = String(file.name || "");
    const lowerName = filename.toLowerCase();
    const mime = String(file.type || "").toLowerCase();
    const isXlsx = lowerName.endsWith(".xlsx") || lowerName.endsWith(".xls") || mime.includes("sheet") || mime.includes("excel");

    if (typeof FileReader === "undefined") {
      validationResult = {
        valid: false,
        errors: [{ field: "file", message: "Peramban tidak mendukung pembacaan file lokal." }]
      };
      renderContent();
      return;
    }

    const reader = new FileReader();
    activeReader = reader;
    isReadingFile = true;
    renderContent();

    if (isXlsx) {
      reader.onload = (e) => {
        if (activeReader === reader) activeReader = null;
        if (!isContextValid() || readGen !== fileReadGeneration) return;
        isReadingFile = false;
        try {
          const buffer = e.target?.result;
          const XLSX = getXLSX();
          const data = new Uint8Array(buffer);
          const workbook = XLSX.read(data, { type: "array" });

          const parseResult = parseAssessmentWorkbook(workbook);
          if (!parseResult.success) {
            parsedPackage = null;
            validationResult = parseResult;
            importPlan = null;
            renderContent();
            return;
          }

          const pkg = parseResult.package;
          const validation = validateAssessmentPackage(pkg);
          if (!validation.valid) {
            parsedPackage = null;
            validationResult = validation;
            importPlan = null;
            renderContent();
            return;
          }

          parsedPackage = pkg;
          validationResult = validation;
          const latestDefs = resolveDefinitions();
          const latestSess = resolveSessions();
          importPlan = planAssessmentPackageImport(pkg, latestDefs);
          lastPlanSignature = computePlanSignature(importPlan, latestSess);
          renderContent();
        } catch (err) {
          parsedPackage = null;
          validationResult = {
            valid: false,
            errors: [
              {
                sheet: "Excel",
                message: `Gagal membaca file Excel: ${err?.message || "Format file tidak didukung."}`
              }
            ]
          };
          importPlan = null;
          renderContent();
        }
      };

      reader.onerror = () => {
        if (activeReader === reader) activeReader = null;
        if (!isContextValid() || readGen !== fileReadGeneration) return;
        isReadingFile = false;
        parsedPackage = null;
        validationResult = {
          valid: false,
          errors: [
            {
              sheet: "File",
              message: "Gagal membaca file dari perangkat."
            }
          ]
        };
        importPlan = null;
        renderContent();
      };

      try {
        reader.readAsArrayBuffer(file);
      } catch (err) {
        if (activeReader === reader) activeReader = null;
        isReadingFile = false;
        validationResult = {
          valid: false,
          errors: [
            {
              sheet: "Excel",
              message: `Gagal memulai pembacaan file Excel: ${err?.message || "Kesalahan file."}`
            }
          ]
        };
        renderContent();
      }
      return;
    }

    // JSON file path
    reader.onload = (e) => {
      if (activeReader === reader) activeReader = null;
      if (!isContextValid() || readGen !== fileReadGeneration) return;
      isReadingFile = false;
      try {
        const text = e.target?.result;
        const parsed = JSON.parse(text);

        const validation = validateAssessmentPackage(parsed);
        if (!validation.valid) {
          parsedPackage = null;
          validationResult = validation;
          importPlan = null;
          renderContent();
          return;
        }

        parsedPackage = parsed;
        validationResult = validation;
        const latestDefs = resolveDefinitions();
        const latestSess = resolveSessions();
        importPlan = planAssessmentPackageImport(parsed, latestDefs);
        lastPlanSignature = computePlanSignature(importPlan, latestSess);
        renderContent();
      } catch (err) {
        parsedPackage = null;
        validationResult = {
          valid: false,
          errors: [
            {
              field: "file",
              message: "File tidak dapat dibaca sebagai format JSON yang valid. Pastikan file tidak rusak."
            }
          ]
        };
        importPlan = null;
        renderContent();
      }
    };

    reader.onerror = () => {
      if (activeReader === reader) activeReader = null;
      if (!isContextValid() || readGen !== fileReadGeneration) return;
      isReadingFile = false;
      parsedPackage = null;
      validationResult = {
        valid: false,
        errors: [
          {
            field: "file",
            message: "Gagal membaca file dari perangkat."
          }
        ]
      };
      importPlan = null;
      renderContent();
    };

    try {
      reader.readAsText(file);
    } catch (err) {
      if (activeReader === reader) activeReader = null;
      isReadingFile = false;
      validationResult = {
        valid: false,
        errors: [
          {
            field: "file",
            message: `Gagal memulai pembacaan file: ${err?.message || "Kesalahan file."}`
          }
        ]
      };
      renderContent();
    }
  }

  function refreshPlanIfReady() {
    if (isClosed || isReadingFile || isSubmitting || !parsedPackage || !importPlan) {
      return;
    }
    const latestDefs = resolveDefinitions();
    const latestSess = resolveSessions();
    const nextPlan = planAssessmentPackageImport(parsedPackage, latestDefs);
    const nextSignature = computePlanSignature(nextPlan, latestSess);
    if (nextSignature !== lastPlanSignature) {
      importPlan = nextPlan;
      lastPlanSignature = nextSignature;
      renderContent();
    }
  }

  renderContent();
  modalOverlay.append(modalContainer);

  modalOverlay.addEventListener("click", (e) => {
    if (e?.target === modalOverlay) {
      closeModal({ reason: "backdrop" });
    }
  });

  modalOverlay._importController = {
    overlay: modalOverlay,
    classId: classRoom?.id ?? null,
    workspaceId,
    isClosed: () => isClosed,
    close: closeModal,
    refreshPlanIfReady
  };

  return modalOverlay;
}

export function openAssessmentImportModal(options = {}) {
  closeWorkspaceAssessmentImport();
  if (options.workspaceSignal?.aborted) {
    return null;
  }
  if (typeof options.isWorkspaceActive === "function" && !options.isWorkspaceActive()) {
    return null;
  }

  const modalOverlay = renderAssessmentImportModal(options);
  activeImportModal = modalOverlay._importController || null;

  const host = typeof document !== "undefined" ? document.body : null;
  if (host && typeof host.appendChild === "function") {
    host.appendChild(modalOverlay);
  }
  return modalOverlay;
}
