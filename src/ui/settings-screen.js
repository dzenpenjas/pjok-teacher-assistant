import { createField, createSelectField, formToObject, recordEdit } from "./form-controls.js";
import { ICONS } from "./icons.js";
import { showToast } from "./feedback.js";
import {
  getGeminiApiKey,
  setGeminiApiKey,
  removeGeminiApiKey
} from "../services/gemini-api-key-storage.js";
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_DISCOVERY_TIMEOUT_MS,
  discoverGeminiModels,
  getCachedGeminiModelCatalog,
  getGeminiModelPreferences,
  setGeminiModelPreferences,
  resolveGeminiModel,
  evaluateModelCompatibility,
  getApiKeyCooldown
} from "../services/gemini-model-service.js";
import {
  getPwaInstallState,
  promptPwaInstall,
  subscribePwaInstallState,
  getPwaDiagnostics,
  isNativeAndroid
} from "../services/pwa-install-service.js";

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

const SETTINGS_TABS = [
  { id: "school-teacher", label: "Profil Sekolah & Guru", icon: () => ICONS.home(16) },
  { id: "academic", label: "Tahun & Semester", icon: () => ICONS.calendar(16) },
  { id: "tags", label: "Tag Siswa", icon: () => ICONS.tag(16) },
  { id: "assessments", label: "Perencanaan Asesmen", icon: () => ICONS.chart(16) },
  { id: "ai", label: "AI", icon: () => ICONS.target(16) },
  { id: "backup", label: "Cadangan Data", icon: () => ICONS.database(16) }
];

let activeSettingsPwaUnsubscribe = null;

export function renderSettingsScreen(state, actions, options = {}) {
  // Clean up any previous settings screen subscription to prevent listener buildup
  if (typeof activeSettingsPwaUnsubscribe === "function") {
    activeSettingsPwaUnsubscribe();
    activeSettingsPwaUnsubscribe = null;
  }

  const screen = createElement("main", "screen wide-screen settings-hub-screen");

  const allowedTabs = [
    "school-teacher",
    "academic",
    "tags",
    "assessments",
    "ai",
    "backup"
  ];

  let activeTab =
    allowedTabs.includes(options.activeTab)
      ? options.activeTab
      : "school-teacher";

  const container = createElement("div", "settings-hub-container");
  screen.append(container);

  function render() {
    container.replaceChildren();

    // 1. Header
    const header = createElement("header", "screen-header-row");
    const titleGroup = createElement("div");
    const eyebrow = createElement("p", "eyebrow");
    eyebrow.append(ICONS.settings(15), document.createTextNode(" Pengaturan & Master Data"));
    titleGroup.append(eyebrow, createElement("h1", "screen-title", "Pengaturan"));
    titleGroup.append(
      createElement(
        "p",
        "screen-copy",
        "Kelola profil sekolah & guru, tahun ajaran, tag kondisi siswa, indikator penilaian, dan cadangan data offline."
      )
    );
    header.append(titleGroup);
    container.append(header);

    if (state.account) {
      const account = createElement("section", "settings-card account-settings");
      account.append(createElement("h2", "section-title", "Akun"));
      if (state.account.email) account.append(createElement("p", "screen-copy", state.account.email));
      const label = state.account.status === "authenticated-offline"
        ? "Akses lokal offline"
        : state.account.status === "authenticated-online"
          ? "Terautentikasi · Online"
          : state.account.message;
      account.append(createElement("p", "screen-copy", label));
      if (state.account.sync) {
        const sync = state.account.sync;
        const labels = {
          synced: "Tersinkron",
          syncing: "Menyinkronkan",
          offline: "Offline · perubahan tersimpan lokal",
          pending: "Menunggu sinkronisasi",
          conflict: "Konflik · perubahan dipertahankan",
          "initial-conflict": "Perlu pilihan pemulihan awal",
          "initial-consent-required": "Persetujuan unggah awal diperlukan",
          failed: "Sinkronisasi gagal"
        };
        account.append(createElement(
          "p", "screen-copy sync-status", `Sinkronisasi: ${labels[sync.status] ?? "Belum tersinkron"} · ${sync.pendingCount ?? 0} perubahan menunggu`
        ));
        if (sync.lastSyncedAt) {
          account.append(createElement("p", "screen-copy", `Sinkron terakhir: ${new Date(sync.lastSyncedAt).toLocaleString()}`));
        }
        if (sync.status === "initial-consent-required") {
          account.append(createElement(
            "p", "screen-copy",
            "Data lokal berikut akan diunggah ke akun yang sedang masuk. Snapshot pemulihan lokal dibuat sebelum unggah."
          ));
          const names = {
            schools: "Sekolah", academicYears: "Tahun ajaran", semesters: "Semester", teachers: "Guru",
            classes: "Kelas", students: "Siswa", studentNotes: "Catatan siswa", studentTags: "Tag siswa",
            sessions: "Sesi", schedules: "Jadwal", attendanceRecords: "Presensi",
            sessionActivities: "Aktivitas sesi", assessmentDefinitions: "Definisi asesmen",
            assessmentSessions: "Sesi asesmen", assessmentResults: "Hasil asesmen",
            growthRecords: "Data pertumbuhan", studentObservations: "Observasi", studentReports: "Rapor"
          };
          const summary = createElement("ul", "sync-data-summary");
          for (const [collection, count] of Object.entries(state.account.syncSummary ?? {})) {
            if (count) summary.append(createElement("li", "", `${names[collection]} · ${count}`));
          }
          account.append(summary);
          const consent = createElement("button", "primary-action compact-action", `Unggah data lokal ke ${state.account.email}`);
          consent.type = "button";
          consent.disabled = state.account.status !== "authenticated-online";
          consent.addEventListener("click", actions.consentInitialUpload);
          account.append(consent);
        }
        if (sync.status === "initial-conflict") {
          account.append(createElement(
            "p", "screen-copy",
            "Data lokal dan cloud sama-sama berisi data tanpa baseline sinkronisasi yang dapat diverifikasi. Tidak ada data yang digabung atau ditimpa."
          ));
          const initialConflict = (sync.conflicts ?? []).find((conflict) => conflict.kind === "initial");
          if (initialConflict) {
            account.append(createElement(
              "p", "screen-copy",
              "Jika memilih data cloud, state lokal dan antrean saat ini terlebih dahulu disimpan sebagai snapshot pemulihan khusus perangkat ini, lalu data cloud diunduh. Pilihan ini tidak mengunggah data lokal."
            ));
            const useCloud = createElement("button", "btn-tool compact-action", `Gunakan data cloud untuk ${state.account.email}`);
            useCloud.type = "button";
            useCloud.disabled = state.account.status !== "authenticated-online";
            useCloud.addEventListener("click", () => {
              useCloud.disabled = true;
              Promise.resolve(actions.resolveInitialSyncUsingCloud?.(initialConflict.id)).catch(() => {
                useCloud.disabled = false;
              });
            });
            account.append(useCloud);
          }
        } else if (sync.status === "conflict") {
          account.append(createElement(
            "p", "screen-copy",
            "Perubahan lokal dan cloud berbeda. Operasi tertunda serta cursor pull dipertahankan; sinkronisasi otomatis berhenti sampai konflik ditinjau."
          ));
          const resolvableConflicts = (sync.conflicts ?? []).filter((conflict) =>
            conflict.kind === "push" || conflict.kind === "pull");
          for (const conflict of resolvableConflicts) {
            if (conflict.needsReview) {
              account.append(createElement(
                "p", "screen-copy sync-conflict-review",
                "Data lokal atau cloud berubah sejak konflik terakhir ditampilkan. Tinjau ulang versi terbaru sebelum memilih resolusi."
              ));
            }
            const choices = createElement("div", "sync-actions");
            const resolve = (choice) => {
              keepLocal.disabled = true;
              useServer.disabled = true;
              Promise.resolve(actions.resolveSyncConflict?.(conflict.id, choice)).catch(() => {
                keepLocal.disabled = false;
                useServer.disabled = false;
              });
            };
            const keepLocal = createElement("button", "btn-tool compact-action", "Pertahankan versi lokal");
            keepLocal.type = "button";
            keepLocal.addEventListener("click", () => resolve("local"));
            const useServer = createElement("button", "btn-tool compact-action", "Gunakan versi cloud");
            useServer.type = "button";
            useServer.addEventListener("click", () => resolve("server"));
            choices.append(keepLocal, useServer);
            account.append(choices);
          }
          if ((sync.conflicts ?? []).some((conflict) =>
            conflict.kind !== "push" && conflict.kind !== "pull" && conflict.kind !== "initial")) {
            account.append(createElement(
              "p", "screen-copy",
              "Konflik pull atau workspace awal perlu ekspor cadangan dan peninjauan manual. Tidak ada pilihan otomatis yang akan menimpa data."
            ));
          }
        }
        const syncActions = createElement("div", "sync-actions");
        const syncNow = createElement("button", "btn-tool compact-action", "Sinkronkan sekarang");
        syncNow.type = "button";
        syncNow.disabled = state.account.status !== "authenticated-online" ||
          ["syncing", "conflict", "initial-conflict", "initial-consent-required"].includes(sync.status);
        syncNow.addEventListener("click", actions.syncNow);
        const diagnostics = createElement("button", "btn-tool compact-action", "Salin diagnostik aman");
        diagnostics.type = "button";
        diagnostics.addEventListener("click", actions.copySyncDiagnostics);
        syncActions.append(syncNow, diagnostics);
        account.append(syncActions);
      }
      if (actions.logout) {
        const logout = createElement("button", "btn-tool compact-action", "Keluar");
        logout.type = "button";
        logout.addEventListener("click", actions.logout);
        account.append(logout);
      }
      container.append(account);
    }

    // 2. Tab switcher
    const tabRow = createElement("div", "settings-nav-tabs");
    SETTINGS_TABS.forEach((tab) => {
      const btn = createElement(
        "button",
        `settings-tab-btn ${activeTab === tab.id ? "is-active" : ""}`
      );
      btn.type = "button";
      btn.append(tab.icon(), document.createTextNode(` ${tab.label}`));
      btn.addEventListener("click", () => {
        if (actions?.setSettingsActiveTab) {
          actions.setSettingsActiveTab(tab.id);
        } else {
          activeTab = tab.id;
          render();
        }
      });
      tabRow.append(btn);
    });
    container.append(tabRow);

    // 3. Tab Content
    const contentBox = createElement("div", "settings-content-box");
    container.append(contentBox);

    if (activeTab === "school-teacher") {
      renderSchoolAndTeacherSection(contentBox);
    } else if (activeTab === "academic") {
      renderAcademicSection(contentBox);
    } else if (activeTab === "tags") {
      renderTagsSection(contentBox);
    } else if (activeTab === "assessments") {
      renderAssessmentsSection(contentBox);
    } else if (activeTab === "ai") {
      renderAiSection(contentBox);
    } else if (activeTab === "backup") {
      renderInstallPwaSection(contentBox);
      renderBackupSection(contentBox);
    }
  }

  // --- SECTION AI: GEMINI API KEY & MODEL CONFIGURATION ---
  let isRefreshingModels = false;
  let modelRefreshError = "";

  function renderAiSection(target) {
    const card = createElement("section", "settings-card");
    const header = createElement("div", "settings-card-header");
    header.append(
      createElement("h2", "section-title", "Pengaturan AI"),
      createElement(
        "p",
        "screen-copy",
        "API key dan pilihan model digunakan untuk fitur AI seperti pembuatan rubrik dan draf laporan siswa."
      )
    );
    card.append(header);

    const storedKey = getGeminiApiKey();
    const hasKey = Boolean(storedKey && storedKey.trim());

    // Status display
    const statusBox = createElement(
      "div",
      `status-banner p-3 rounded-lg text-xs font-semibold mb-4 ${
        hasKey
          ? "bg-emerald-50 text-emerald-800 border border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800"
          : "bg-amber-50 text-amber-800 border border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800"
      }`
    );
    statusBox.textContent = `Status: ${hasKey ? "API key tersimpan di perangkat" : "API key belum dikonfigurasi"}`;
    card.append(statusBox);

    const form = createElement("form", "master-form");

    const keyField = createElement("label", "field");
    keyField.append(createElement("span", "field-label", "Gemini API Key"));

    const keyInput = document.createElement("input");
    keyInput.type = "password";
    keyInput.name = "geminiApiKey";
    keyInput.className = "input-text";
    keyInput.placeholder = "Masukkan Gemini API Key...";
    keyInput.autocomplete = "off";
    if (hasKey) {
      keyInput.placeholder = "Masukkan key baru untuk mengganti key tersimpan";
    }
    keyField.append(keyInput);

    const btnGroup = createElement("div", "flex items-center gap-2 mt-2");

    const saveBtn = createElement("button", "primary-action compact-action", "Simpan API Key");
    saveBtn.type = "submit";

    const deleteBtn = createElement("button", "text-button danger-button compact-action", "Hapus API Key");
    deleteBtn.type = "button";
    deleteBtn.disabled = !hasKey;
    deleteBtn.addEventListener("click", () => {
      removeGeminiApiKey();
      if (getGeminiApiKey()) {
        showToast("API Key gagal dihapus dari perangkat.");
        return;
      }
      keyInput.value = "";
      modelRefreshError = "";
      showToast("API Key dihapus");
      render();
    });

    btnGroup.append(saveBtn, deleteBtn);
    form.append(keyField, btnGroup);

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const val = keyInput.value.trim();
      if (!val) {
        showToast("Masukkan API Key yang valid");
        return;
      }
      const saved = setGeminiApiKey(val);
      if (saved) {
        modelRefreshError = "";
        showToast("API Key disimpan");
        render();
      } else {
        showToast("API Key gagal disimpan di browser. Periksa izin penyimpanan atau coba kembali.");
      }
    });

    card.append(form);

    // Model Selection & Discovery Block
    const modelPrefs = getGeminiModelPreferences(storedKey);
    const cachedCatalog = hasKey ? getCachedGeminiModelCatalog(storedKey, { allowExpired: true }) : null;
    const resolvedModel = resolveGeminiModel({
      apiKey: storedKey,
      catalog: cachedCatalog,
      prefs: modelPrefs
    });
    const catalogModels = Array.isArray(cachedCatalog?.models) ? cachedCatalog.models : [];
    const activeCooldown = hasKey ? getApiKeyCooldown(storedKey) : { active: false };

    const getCompatLabel = (level) => {
      if (level === "verified") return "Terverifikasi";
      if (level === "incompatible") return "Tidak Kompatibel";
      return "Diperkirakan";
    };

    const modelSection = createElement(
      "div",
      "mt-5 pt-4 border-t border-slate-200 dark:border-slate-700 space-y-3"
    );
    modelSection.append(createElement("h3", "font-bold text-sm", "Model AI Gemini"));

    if (activeCooldown.active && activeCooldown.remainingSeconds > 0) {
      modelSection.append(
        createElement(
          "div",
          "p-2.5 rounded-lg border border-amber-200 bg-amber-50 text-amber-900 dark:bg-amber-950/40 dark:border-amber-800 dark:text-amber-200 text-xs font-medium",
          `⏳ Masa jeda batas permintaan (Retry-After) sedang aktif untuk API key ini: sekitar ${activeCooldown.remainingSeconds} detik lagi.`
        )
      );
    }

    const activeModelInfo = createElement(
      "div",
      `p-3 rounded-lg border text-xs space-y-1 ${
        (resolvedModel.mode === "manual" && resolvedModel.isAvailable === false) ||
        resolvedModel.availabilityStatus === "no_compatible_model"
          ? "bg-amber-50 border-amber-200 text-amber-900 dark:bg-amber-950/40 dark:border-amber-800 dark:text-amber-200"
          : "bg-slate-50 border-slate-200 text-slate-800 dark:bg-slate-800/60 dark:border-slate-700 dark:text-slate-200"
      }`
    );
    activeModelInfo.append(
      createElement(
        "p",
        "font-semibold",
        `Model Aktif: ${resolvedModel.modelId || DEFAULT_GEMINI_MODEL} (${resolvedModel.mode === "manual" ? "Manual" : "Otomatis"}) • Kompatibilitas: ${getCompatLabel(resolvedModel.compatibilityLevel)}`
      )
    );
    if (resolvedModel.modelInfo?.inputTokenLimit || resolvedModel.modelInfo?.outputTokenLimit) {
      activeModelInfo.append(
        createElement(
          "p",
          "text-subtle text-xs",
          `Kapasitas token: Input ${resolvedModel.modelInfo.inputTokenLimit ?? "-"} • Output ${resolvedModel.modelInfo.outputTokenLimit ?? "-"}`
        )
      );
    }

    if (cachedCatalog && catalogModels.length > 0) {
      const updatedLabel = cachedCatalog.fetchedAt
        ? new Date(cachedCatalog.fetchedAt).toLocaleString()
        : "-";
      const expiryLabel = cachedCatalog.isExpired ? " (perlu pembaruan)" : "";
      activeModelInfo.append(
        createElement(
          "p",
          "text-subtle text-xs",
          `Daftar model tersedia: ${catalogModels.length} model • Terakhir diperbarui: ${updatedLabel}${expiryLabel}`
        )
      );
    } else {
      activeModelInfo.append(
        createElement(
          "p",
          "text-subtle text-xs",
          hasKey
            ? `Daftar model belum diperbarui dari Google. Standar awal: ${DEFAULT_GEMINI_MODEL}.`
            : "Simpan API Key terlebih dahulu untuk memeriksa daftar model yang tersedia."
        )
      );
    }

    if (resolvedModel.availabilityWarning) {
      activeModelInfo.append(
        createElement("p", "text-amber-800 dark:text-amber-300 text-xs font-medium", `⚠️ ${resolvedModel.availabilityWarning}`)
      );
    }
    if (modelRefreshError) {
      activeModelInfo.append(
        createElement("p", "text-red-700 dark:text-red-300 text-xs font-medium", `⚠️ ${modelRefreshError}`)
      );
    }
    modelSection.append(activeModelInfo);

    const modeField = createElement("label", "field");
    modeField.append(createElement("span", "field-label", "Mode Pemilihan Model"));
    const modeSelect = document.createElement("select");
    modeSelect.name = "aiModelMode";
    modeSelect.className = "input-text";

    const autoOpt = document.createElement("option");
    autoOpt.value = "auto";
    autoOpt.textContent = "Otomatis (Pilih model stabil terbaik)";
    autoOpt.selected = modelPrefs.mode !== "manual";

    const manualOpt = document.createElement("option");
    manualOpt.value = "manual";
    manualOpt.textContent = "Manual (Gunakan model pilihan sendiri)";
    manualOpt.selected = modelPrefs.mode === "manual";

    modeSelect.append(autoOpt, manualOpt);
    modeSelect.addEventListener("change", (e) => {
      const nextMode = e.target.value === "manual" ? "manual" : "auto";
      const updates = { mode: nextMode };
      if (nextMode === "manual" && !modelPrefs.manualModelId) {
        updates.manualModelId = resolvedModel.modelId || DEFAULT_GEMINI_MODEL;
      }
      setGeminiModelPreferences(updates, storedKey);
      showToast(nextMode === "manual" ? "Mode pemilihan model: Manual" : "Mode pemilihan model: Otomatis");
      render();
    });
    modeField.append(modeSelect);
    modelSection.append(modeField);

    const modelField = createElement("label", "field");
    modelField.append(
      createElement(
        "span",
        "field-label",
        modelPrefs.mode === "manual" ? "Model Pilihan Manual" : "Model Pilihan Otomatis Saat Ini"
      )
    );
    const modelSelect = document.createElement("select");
    modelSelect.name = "aiSelectedModel";
    modelSelect.className = "input-text";
    modelSelect.disabled = modelPrefs.mode !== "manual";

    const selectOptionsMap = new Map();
    if (catalogModels.length > 0) {
      catalogModels.forEach((m) => {
        const tierLabel = m.tier === "flash"
          ? "Flash Stabil"
          : (m.tier === "flash-lite" ? "Flash Lite" : (m.tier === "pro" ? "Pro" : "Teks"));
        const stabilityLabel = m.isStable ? tierLabel : `${tierLabel} / Preview`;
        const evalCompat = evaluateModelCompatibility(m, { apiKey: storedKey });
        const compatLabel = getCompatLabel(evalCompat.level);
        selectOptionsMap.set(m.id, `${m.displayName || m.id} (${m.id} • ${stabilityLabel} • ${compatLabel})`);
      });
    } else {
      selectOptionsMap.set(DEFAULT_GEMINI_MODEL, `${DEFAULT_GEMINI_MODEL} (Default awal)`);
    }

    if (modelPrefs.mode === "manual" && modelPrefs.manualModelId && !selectOptionsMap.has(modelPrefs.manualModelId)) {
      selectOptionsMap.set(
        modelPrefs.manualModelId,
        `${modelPrefs.manualModelId} ${catalogModels.length > 0 ? "(Tidak tersedia di daftar key ini)" : "(Pilihan tersimpan)"}`
      );
    }

    const currentValue = modelPrefs.mode === "manual"
      ? (modelPrefs.manualModelId || resolvedModel.modelId || DEFAULT_GEMINI_MODEL)
      : (resolvedModel.modelId || DEFAULT_GEMINI_MODEL);

    selectOptionsMap.forEach((label, id) => {
      const opt = document.createElement("option");
      opt.value = id;
      opt.textContent = label;
      opt.selected = id === currentValue;
      modelSelect.append(opt);
    });

    modelSelect.addEventListener("change", (e) => {
      const chosenId = e.target.value;
      setGeminiModelPreferences({ mode: "manual", manualModelId: chosenId }, storedKey);
      showToast(`Model AI diatur ke ${chosenId}`);
      render();
    });
    modelField.append(modelSelect);
    modelSection.append(modelField);

    const modelActionsRow = createElement("div", "flex items-center gap-2 flex-wrap");
    const refreshModelsBtn = createElement(
      "button",
      "btn-tool compact-action",
      isRefreshingModels ? "Memperbarui Daftar Model..." : "Perbarui Daftar Model"
    );
    refreshModelsBtn.type = "button";
    refreshModelsBtn.disabled = !hasKey || isRefreshingModels;
    refreshModelsBtn.addEventListener("click", async () => {
      if (!hasKey || isRefreshingModels) return;
      isRefreshingModels = true;
      modelRefreshError = "";
      render();
      try {
        const result = await discoverGeminiModels({
          apiKey: storedKey,
          forceRefresh: true,
          timeoutMs: DEFAULT_DISCOVERY_TIMEOUT_MS
        });
        const count = Array.isArray(result?.models) ? result.models.length : 0;
        showToast(
          count > 0
            ? `Daftar model diperbarui (${count} model tersedia)`
            : "Tidak ada model generateContent yang cocok ditemukan."
        );
      } catch (err) {
        modelRefreshError = err?.message || "Gagal memperbarui daftar model dari Gemini.";
        showToast("Gagal memperbarui daftar model");
      } finally {
        isRefreshingModels = false;
        render();
      }
    });
    modelActionsRow.append(refreshModelsBtn);
    modelSection.append(modelActionsRow);

    card.append(
      modelSection,
      createElement(
        "p",
        "text-subtle text-xs mt-4",
        "Key disimpan di browser atau aplikasi ini. Saat Anda memakai fitur AI, data yang dipilih dikirim langsung ke Google Gemini. Gunakan key pribadi dan hindari menyimpannya di perangkat bersama."
      )
    );
    target.append(card);
  }

  // --- SECTION 1: SINGLETON SCHOOL & TEACHER ---
  function renderSchoolAndTeacherSection(target) {
    const school = (state.schools || [])[0] || { name: "", address: "", phone: "" };
    const teacher = (state.teachers || [])[0] || { name: "", employeeNumber: "", phone: "" };

    // School Card
    const schoolCard = createElement("section", "settings-card");
    const sHeader = createElement("div", "settings-card-header");
    sHeader.append(
      createElement("h2", "section-title", "Profil Sekolah (Tunggal)"),
      createElement("p", "screen-copy", "Hanya ada 1 sekolah aktif yang digunakan sebagai identitas pembelajaran dan administrasi PJOK.")
    );
    schoolCard.append(sHeader);

    const schoolForm = createElement("form", "master-form");
    const sNameField = createField({ label: "Nama Sekolah / SD", name: "name", value: school.name || "", required: true });
    const sAddrField = createField({ label: "Alamat Sekolah", name: "address", value: school.address || "" });
    const sPhoneField = createField({ label: "Nomor Telepon / Kontak", name: "phone", value: school.phone || "" });
    
    const sSubmitBtn = createElement("button", "primary-action compact-action", "Simpan Profil Sekolah");
    sSubmitBtn.type = "submit";

    schoolForm.append(sNameField, sAddrField, sPhoneField, sSubmitBtn);
    schoolForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const payload = formToObject(schoolForm);
      if (actions?.saveSchoolProfile) {
        const [patch, expected] = recordEdit(school, payload, { name: school.name || "", address: school.address || "", phone: school.phone || "" });
        let res = actions.saveSchoolProfile(patch, { ...expected, id: school.id });
        if (res?.then) res = await res;
        if (!res || res.success !== false) {
          showToast("Profil tersimpan");
        }
      }
    });

    schoolCard.append(schoolForm);
    target.append(schoolCard);

    // Teacher Card
    const teacherCard = createElement("section", "settings-card");
    const tHeader = createElement("div", "settings-card-header");
    tHeader.append(
      createElement("h2", "section-title", "Profil Guru PJOK (Tunggal)"),
      createElement("p", "screen-copy", "Hanya ada 1 guru PJOK aktif yang memimpin kegiatan pembelajaran di lapangan.")
    );
    teacherCard.append(tHeader);

    const teacherForm = createElement("form", "master-form");
    const tNameField = createField({ label: "Nama Lengkap Guru PJOK", name: "name", value: teacher.name || "", required: true });
    const tNipField = createField({ label: "NIP / NUPTK", name: "employeeNumber", value: teacher.employeeNumber || "" });
    const tPhoneField = createField({ label: "Nomor WhatsApp / HP", name: "phone", value: teacher.phone || "" });

    const tSubmitBtn = createElement("button", "primary-action compact-action", "Simpan Profil Guru");
    tSubmitBtn.type = "submit";

    teacherForm.append(tNameField, tNipField, tPhoneField, tSubmitBtn);
    teacherForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const payload = formToObject(teacherForm);
      if (actions?.saveTeacherProfile) {
        const [patch, expected] = recordEdit(teacher, payload, { name: teacher.name || "", employeeNumber: teacher.employeeNumber || "", phone: teacher.phone || "" });
        let res = actions.saveTeacherProfile(patch, { ...expected, id: teacher.id });
        if (res?.then) res = await res;
        if (!res || res.success !== false) {
          showToast("Profil tersimpan");
        }
      }
    });

    teacherCard.append(teacherForm);
    target.append(teacherCard);
  }

  // --- SECTION 2: ACADEMIC YEARS & SEMESTERS ---
  function renderAcademicSection(target) {
    const grid = createElement("div", "settings-two-col-grid");

    // Academic Years
    const ayCard = createElement("section", "settings-card");
    ayCard.append(createElement("h2", "section-title", "Tahun Ajaran"));

    const ayForm = createElement("form", "master-form");
    ayForm.append(
      createField({ label: "Nama Tahun Ajaran (misal: 2025/2026)", name: "name", required: true }),
      createElement("button", "primary-action compact-action", "Tambah Tahun Ajaran")
    );
    ayForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const payload = formToObject(ayForm);
      if (actions?.createAcademicYear) {
        actions.createAcademicYear(payload);
      }
    });
    ayCard.append(ayForm);

    const ayList = createElement("div", "record-list");
    (state.academicYears || []).forEach((ay) => {
      const row = createElement("div", "record-row");
      row.append(createElement("strong", "", ay.name));
      const delBtn = createElement("button", "text-button danger-button", "Hapus");
      delBtn.type = "button";
      delBtn.addEventListener("click", () => actions.deleteAcademicYear(ay.id));
      row.append(delBtn);
      ayList.append(row);
    });
    ayCard.append(ayList);
    grid.append(ayCard);

    // Semesters
    const semCard = createElement("section", "settings-card");
    semCard.append(createElement("h2", "section-title", "Semester"));

    const semForm = createElement("form", "master-form");
    semForm.append(
      createField({ label: "Nama Semester (misal: Ganjil / Genap)", name: "name", required: true }),
      createElement("button", "primary-action compact-action", "Tambah Semester")
    );
    semForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const payload = formToObject(semForm);
      if (actions?.createSemester) {
        actions.createSemester(payload);
      }
    });
    semCard.append(semForm);

    const semList = createElement("div", "record-list");
    (state.semesters || []).forEach((sem) => {
      const row = createElement("div", "record-row");
      row.append(createElement("strong", "", sem.name));
      const delBtn = createElement("button", "text-button danger-button", "Hapus");
      delBtn.type = "button";
      delBtn.addEventListener("click", () => actions.deleteSemester(sem.id));
      row.append(delBtn);
      semList.append(row);
    });
    semCard.append(semList);
    grid.append(semCard);

    target.append(grid);
  }

  // --- SECTION 3: STUDENT TAGS ---
  function renderTagsSection(target) {
    const card = createElement("section", "settings-card");
    card.append(
      createElement("h2", "section-title", "Tag Kondisi & Catatan Khusus Siswa"),
      createElement(
        "p",
        "screen-copy",
        "Tag digunakan untuk memberi peringatan kesehatan (misal: Asma, Riwayat Kejang, Cedera Lutut) atau tanda kebugaran berbakat saat mengajar di lapangan."
      )
    );

    const form = createElement("form", "master-form");
    form.append(
      createField({ label: "Nama Tag (misal: Asma / Cedera Kaki / Perlu Perhatian)", name: "name", required: true }),
      createField({ label: "Warna Label (Hex, misal: #dc2626 merah, #ea580c oranye)", name: "color", value: "#dc2626" }),
      createElement("button", "primary-action compact-action", "Tambah Tag")
    );
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const payload = formToObject(form);
      if (actions?.createTag) {
        actions.createTag(payload);
      }
    });
    card.append(form);

    const list = createElement("div", "record-list");
    (state.studentTags || []).forEach((tag) => {
      const row = createElement("div", "record-row");
      const tagContent = createElement("div", "tag-item-preview");
      const pill = createElement("span", "student-tag-pill", tag.name);
      pill.style.backgroundColor = tag.color ? `${tag.color}25` : "#e2e8f0";
      pill.style.color = tag.color || "#334155";
      tagContent.append(pill);

      const delBtn = createElement("button", "text-button danger-button", "Hapus");
      delBtn.type = "button";
      delBtn.addEventListener("click", () => actions.deleteTag(tag.id));

      row.append(tagContent, delBtn);
      list.append(row);
    });
    card.append(list);

    target.append(card);
  }

  // --- SECTION 4: ASSESSMENT DEFINITIONS / PLANNING ---
  function renderAssessmentsSection(target) {
    const card = createElement("section", "settings-card");
    card.append(
      createElement("h2", "section-title", "Perencanaan Asesmen"),
      createElement(
        "p",
        "screen-copy",
        "Rancang asesmen yang akan digunakan di kelas. Tentukan jenis asesmen, materi, bentuk pelaksanaan, metode penilaian, instrumen, dan rubrik."
      )
    );

    const form = createElement("form", "master-form");
    
    const methodField = createSelectField({
      label: "Tipe Skoring",
      name: "method",
      options: [
        { value: "rubric", label: "Rubrik" },
        { value: "numeric", label: "Nilai Angka" },
        { value: "stopwatch", label: "Stopwatch / Waktu" }
      ]
    });

    const scaleField = createSelectField({
      label: "Skala Rubrik",
      name: "rubricScale",
      value: "5",
      options: [
        { value: "3", label: "Skala 1–3" },
        { value: "4", label: "Skala 1–4" },
        { value: "5", label: "Skala 1–5" }
      ]
    });

    const rubricEditorContainer = createElement("div", "rubric-editor-container");
    rubricEditorContainer.style.marginTop = "12px";
    rubricEditorContainer.style.marginBottom = "12px";

    form.append(
      createField({ label: "Nama Rencana Asesmen (misal: Penilaian Gerak Lokomotor Dasar)", name: "name", required: true }),
      createSelectField({
        label: "Jenis Asesmen",
        name: "purpose",
        value: "formative",
        options: [
          { value: "pretest", label: "Pretest" },
          { value: "formative", label: "Harian / Formatif" },
          { value: "posttest", label: "Posttest" },
          { value: "midterm", label: "Tengah Semester" },
          { value: "final", label: "Akhir Semester" }
        ]
      }),
      createSelectField({
        label: "Kategori Penilaian",
        name: "category",
        options: [
          { value: "keterampilan", label: "Keterampilan Gerak & Teknik" },
          { value: "kebugaran", label: "Kebugaran Jasmani (TKJI)" },
          { value: "sikap", label: "Sikap / Perilaku Sportif" },
          { value: "pengetahuan", label: "Pengetahuan Gerak" }
        ]
      }),
      createSelectField({
        label: "Bentuk Asesmen",
        name: "assessmentType",
        options: [
          { value: "written", label: "Tes Tertulis" },
          { value: "oral", label: "Tes Lisan" },
          { value: "practice", label: "Praktik" },
          { value: "observation", label: "Observasi" }
        ]
      }),
      methodField,
      createField({ label: "Nilai Maksimal (untuk Nilai Angka)", name: "maxValue", type: "number" }),
      scaleField,
      rubricEditorContainer
    );

    // Textarea Materials
    const matLabel = createElement("label", "field");
    matLabel.append(
      createElement("span", "", "Materi Pokok (Satu materi per baris)"),
      createElement("span", "text-subtle text-xs", "Ketik tiap topik materi di baris baru")
    );
    const matTextarea = document.createElement("textarea");
    matTextarea.name = "materials";
    matTextarea.rows = 3;
    matTextarea.className = "input-text";
    matTextarea.placeholder = "Contoh:\nLokomotor\nNon Lokomotor\nManipulatif";
    matLabel.append(matTextarea);
    form.append(matLabel);

    // Textarea Questions
    const qLabel = createElement("label", "field");
    qLabel.append(
      createElement("span", "", "Pertanyaan / Butir Instrumen (Opsional)"),
      createElement("span", "text-subtle text-xs", "Satu butir/soal per baris")
    );
    const qTextarea = document.createElement("textarea");
    qTextarea.name = "questions";
    qTextarea.rows = 3;
    qTextarea.className = "input-text";
    qTextarea.placeholder = "Contoh:\nJelaskan cara melakukan awalan lari cepat.\nSebutkan 3 variasi gerak melempar bola.";
    qLabel.append(qTextarea);
    form.append(qLabel);

    // Textarea Instructions
    const instLabel = createElement("label", "field");
    instLabel.append(
      createElement("span", "", "Panduan / Instruksi Penilaian (Opsional)"),
      createElement("span", "text-subtle text-xs", "Panduan pelaksanaan bagi guru saat pengambilan nilai")
    );
    const instTextarea = document.createElement("textarea");
    instTextarea.name = "instructions";
    instTextarea.rows = 2;
    instTextarea.className = "input-text";
    instTextarea.placeholder = "Contoh:\nSiswa melakukan gerakan 3 kali percobaan, ambil capaian teknik terbaik.";
    instLabel.append(instTextarea);
    form.append(instLabel);

    form.append(
      createField({ label: "Deskripsi Indikator / Kriteria", name: "description" }),
      createElement("button", "primary-action compact-action", "Tambah Rencana Asesmen")
    );

    const methodSelect = methodField.querySelector('select[name="method"]');
    const scaleSelect = scaleField.querySelector('select[name="rubricScale"]');

    function getDefaultLevels(scale) {
      if (scale === 3) {
        return [
          {
            level: 1,
            label: "Perlu Bimbingan",
            desc: "Belum menunjukkan kemampuan yang dinilai dan masih memerlukan bimbingan penuh."
          },
          {
            level: 2,
            label: "Cukup",
            desc: "Mampu menunjukkan kemampuan utama dengan cukup baik."
          },
          {
            level: 3,
            label: "Baik",
            desc: "Mampu menunjukkan kemampuan dengan sangat baik dan mandiri."
          }
        ];
      }
      if (scale === 4) {
        return [
          {
            level: 1,
            label: "Perlu Bimbingan",
            desc: "Belum menunjukkan kemampuan yang dinilai dan masih memerlukan bimbingan penuh."
          },
          {
            level: 2,
            label: "Cukup",
            desc: "Mulai menunjukkan kemampuan tetapi masih memerlukan banyak arahan atau bantuan."
          },
          {
            level: 3,
            label: "Baik",
            desc: "Mampu menunjukkan kemampuan utama dengan baik secara konsisten."
          },
          {
            level: 4,
            label: "Sangat Baik",
            desc: "Mampu menunjukkan kemampuan dengan sangat baik, mandiri, dan konsisten."
          }
        ];
      }
      // Scale 5
      return [
        {
          level: 1,
          label: "Belum Berkembang",
          desc: "Belum menunjukkan kemampuan yang dinilai dan masih memerlukan bimbingan penuh."
        },
        {
          level: 2,
          label: "Mulai Berkembang",
          desc: "Mulai menunjukkan kemampuan tetapi masih memerlukan banyak arahan atau bantuan."
        },
        {
          level: 3,
          label: "Cukup Berkembang",
          desc: "Mampu menunjukkan kemampuan utama dengan cukup baik, meskipun belum konsisten."
        },
        {
          level: 4,
          label: "Berkembang Baik",
          desc: "Mampu menunjukkan kemampuan dengan baik dan relatif mandiri."
        },
        {
          level: 5,
          label: "Berkembang Sangat Baik",
          desc: "Mampu menunjukkan kemampuan dengan sangat baik, mandiri, dan konsisten."
        }
      ];
    }

    const rubricDescriptions = {};

    function syncRubricEditor() {
      rubricEditorContainer.replaceChildren();
      const scale = Number(scaleSelect.value) || 5;
      const defaults = getDefaultLevels(scale);

      defaults.forEach((item) => {
        const row = createElement("div", "field");
        row.style.marginTop = "8px";
        const labelSpan = createElement("span", "font-medium text-sm text-subtle", `Rubrik ${item.level} — ${item.label}`);
        const textarea = document.createElement("textarea");
        textarea.className = "input-text";
        textarea.rows = 2;
        textarea.placeholder = `Deskripsi level ${item.level}...`;
        textarea.value = rubricDescriptions[`${scale}-${item.level}`] || item.desc;
        
        textarea.addEventListener("input", (e) => {
          rubricDescriptions[`${scale}-${item.level}`] = e.target.value;
        });

        row.append(labelSpan, textarea);
        rubricEditorContainer.append(row);
      });
    }

    function syncVisibility() {
      const isRubric = methodSelect.value === "rubric";
      const isNumeric = methodSelect.value === "numeric";
      
      if (isRubric) {
        scaleField.style.display = "";
        rubricEditorContainer.style.display = "";
        syncRubricEditor();
      } else {
        scaleField.style.display = "none";
        rubricEditorContainer.style.display = "none";
      }

      // Show/hide maxValue for numeric
      const maxValField = form.querySelector('input[name="maxValue"]').closest('.field');
      if (maxValField) {
        maxValField.style.display = isNumeric ? "" : "none";
      }
    }

    methodSelect.addEventListener("change", syncVisibility);
    scaleSelect.addEventListener("change", syncRubricEditor);

    // Initial sync
    syncVisibility();

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const payload = formToObject(form);
      
      if (payload.method === "numeric") {
        const maxValue = Number(payload.maxValue);
        if (!Number.isFinite(maxValue) || maxValue <= 0) {
          showToast("Nilai Maksimal harus berupa angka lebih besar dari 0");
          return;
        }
        payload.maxValue = maxValue;
      }

      const isRubric = payload.method === "rubric";

      let finalScale = 0;
      let finalLevels = [];

      if (isRubric) {
        finalScale = Number(payload.rubricScale) || 5;
        const defaultLevels = getDefaultLevels(finalScale);
        const textareas = rubricEditorContainer.querySelectorAll("textarea");
        finalLevels = defaultLevels.map((item, index) => {
          const customDesc = textareas[index] ? textareas[index].value.trim() : "";
          return {
            level: item.level,
            label: item.label,
            desc: customDesc || item.desc
          };
        });
      }

      const materials = (matTextarea.value || "")
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      const questions = (qTextarea.value || "")
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      const instructions = (instTextarea.value || "").trim();

      const fullPayload = {
        ...payload,
        rubricScale: finalScale,
        rubricLevels: finalLevels,
        materials,
        questions,
        instructions
      };

      if (actions?.createAssessmentDefinition) {
        actions.createAssessmentDefinition(fullPayload);
      }
    });
    card.append(form);

    const list = createElement("div", "record-list");
    (state.assessmentDefinitions || []).forEach((def) => {
      const row = createElement("div", "record-row");
      const content = createElement("div");

      const categoryMap = {
        keterampilan: "Keterampilan",
        kebugaran: "Kebugaran",
        sikap: "Sikap",
        pengetahuan: "Pengetahuan"
      };
      const catLabel = categoryMap[(def.category || "").toLowerCase()] || def.category || "-";

      const purposeMap = {
        pretest: "Pretest",
        formative: "Formatif",
        posttest: "Posttest",
        midterm: "UTS",
        final: "UAS"
      };
      const purposeLabel = purposeMap[def.purpose] || def.purpose || "Formatif";

      const typeMap = {
        written: "Tertulis",
        oral: "Lisan",
        practice: "Praktik",
        observation: "Observasi"
      };
      const typeLabel = typeMap[def.assessmentType] || (def.assessmentType && def.assessmentType !== "unspecified" ? def.assessmentType : "Belum ditentukan");

      let methodLabel = "Rubrik 1–5";
      const methodKey = def.method;
      if (methodKey === "numeric") {
        methodLabel = "Nilai Angka";
      } else if (methodKey === "stopwatch") {
        methodLabel = "Stopwatch";
      } else if (methodKey === "rubric") {
        methodLabel = def.rubricScale ? `Rubrik 1–${def.rubricScale}` : "Rubrik 1–5";
      }

      content.append(
        createElement("strong", "", def.name),
        createElement("span", "", `${purposeLabel} • ${catLabel} • ${typeLabel} • ${methodLabel}`)
      );
      if (def.materials && def.materials.length > 0) {
        content.append(createElement("p", "screen-copy text-xs", `Materi: ${def.materials.join(", ")}`));
      }
      if (def.description) {
        content.append(createElement("p", "screen-copy", def.description));
      }

      const delBtn = createElement("button", "text-button danger-button", "Hapus");
      delBtn.type = "button";
      delBtn.addEventListener("click", () => actions.deleteAssessmentDefinition(def.id));

      row.append(content, delBtn);
      list.append(row);
    });
    card.append(list);

    target.append(card);
  }

  // --- SECTION: INSTAL APLIKASI PJOK (PWA) ---
  function renderInstallPwaSection(target) {
    if (isNativeAndroid()) return;
    const card = createElement("section", "settings-card pwa-install-card");

    const header = createElement("div", "settings-card-header");
    const title = createElement("h2", "section-title", "Instal Aplikasi PJOK");
    const desc = createElement(
      "p",
      "screen-copy",
      "Pasang aplikasi di perangkat agar dapat dibuka langsung dari layar utama, seperti aplikasi biasa."
    );
    header.append(title, desc);
    card.append(header);

    const installState = getPwaInstallState();
    const platform = installState.platform || {};
    const diagnostics = getPwaDiagnostics();

    // 1. If already installed in standalone mode:
    if (installState.isInstalled) {
      const statusRow = createElement("div", "pwa-status-row");
      const statusBadge = createElement("div", "pwa-status-badge is-installed");
      statusBadge.append(
        ICONS.check ? ICONS.check(18) : createElement("span", "", "✓"),
        document.createTextNode(" Aplikasi sudah terinstal")
      );
      statusRow.append(statusBadge);
      card.append(statusRow);

      const subText = createElement(
        "p",
        "pwa-installed-note",
        "Aplikasi sedang berjalan dalam mode mandiri (PWA) di perangkat Anda."
      );
      card.append(subText);
    } else {
      // 2. If not standalone / not yet installed:
      const statusRow = createElement("div", "pwa-status-row");
      const statusBadge = createElement("div", "pwa-status-badge");

      let statusText = "Pemasangan Manual Tersedia";
      let statusClass = "is-unsupported";
      let statusIcon = ICONS.info ? ICONS.info(16) : createElement("span", "", "ℹ");

      if (installState.status === "ready" || installState.canPrompt) {
        statusText = "Siap Dipasang Langsung";
        statusClass = "is-ready";
        statusIcon = ICONS.download ? ICONS.download(16) : createElement("span", "", "⬇");
      } else if (installState.status === "waiting_confirmation") {
        statusText = "Menunggu Konfirmasi Browser";
        statusClass = "is-waiting";
        statusIcon = ICONS.sync ? ICONS.sync(16) : createElement("span", "", "⏳");
      } else if (installState.status === "dismissed") {
        statusText = "Pemasangan Dibatalkan";
        statusClass = "is-dismissed";
        statusIcon = ICONS.close ? ICONS.close(16) : createElement("span", "", "✕");
      }

      statusBadge.classList.add(statusClass);
      statusBadge.append(statusIcon, document.createTextNode(` ${statusText}`));
      statusRow.append(statusBadge);
      card.append(statusRow);

      // Actions row (Always shows the primary install button!)
      const actionsRow = createElement("div", "pwa-install-actions");

      // PRIMARY ACTION: ALWAYS "Instal Aplikasi PJOK"
      const installBtn = createElement("button", "primary-action compact-action pwa-install-btn");
      installBtn.type = "button";
      installBtn.append(
        ICONS.install ? ICONS.install(16) : (ICONS.download ? ICONS.download(16) : createElement("span", "", "⬇")),
        document.createTextNode(" Instal Aplikasi PJOK")
      );

      // SECONDARY ACTION: "Petunjuk & Diagnostik"
      let isGuideOpen = false;
      const toggleGuideBtn = createElement("button", "pwa-secondary-btn secondary-action compact-action pwa-guide-btn");
      toggleGuideBtn.type = "button";
      toggleGuideBtn.setAttribute("aria-expanded", "false");
      toggleGuideBtn.append(
        ICONS.help ? ICONS.help(16) : (ICONS.info ? ICONS.info(16) : createElement("span", "", "📖")),
        document.createTextNode(" Petunjuk & Diagnostik")
      );

      // Guide and Diagnostics container
      const guideBox = createElement("div", "pwa-guide-box");
      guideBox.setAttribute("role", "region");
      guideBox.setAttribute("aria-label", "Petunjuk dan Diagnostik PWA");

      const updateGuideDisplay = (focusBox = false) => {
        if (isGuideOpen) {
          guideBox.classList.add("is-open", "is-expanded");
          guideBox.style.display = "block";
          toggleGuideBtn.setAttribute("aria-expanded", "true");
          toggleGuideBtn.replaceChildren(
            ICONS.close ? ICONS.close(16) : createElement("span", "", "✕"),
            document.createTextNode(" Tutup Petunjuk & Diagnostik")
          );
          if (focusBox && typeof guideBox.scrollIntoView === "function") {
            guideBox.scrollIntoView({ behavior: "smooth", block: "nearest" });
          }
        } else {
          guideBox.classList.remove("is-open", "is-expanded");
          guideBox.style.display = "none";
          toggleGuideBtn.setAttribute("aria-expanded", "false");
          toggleGuideBtn.replaceChildren(
            ICONS.help ? ICONS.help(16) : (ICONS.info ? ICONS.info(16) : createElement("span", "", "📖")),
            document.createTextNode(" Petunjuk & Diagnostik")
          );
        }
      };
      updateGuideDisplay(false);

      toggleGuideBtn.addEventListener("click", () => {
        isGuideOpen = !isGuideOpen;
        updateGuideDisplay(isGuideOpen);
        if (isGuideOpen) {
          showToast("Petunjuk pemasangan & hasil diagnostik ditampilkan di bawah.", 2500);
        }
      });

      // Primary Button Click Handler
      installBtn.addEventListener("click", async () => {
        if (installState.canPrompt) {
          // Automatic prompt available: call prompt() immediately!
          installBtn.disabled = true;
          installBtn.textContent = "Menunggu respons browser...";
          try {
            const res = await promptPwaInstall();
            if (res.outcome === "accepted") {
              showToast("Permintaan pemasangan diterima. Menunggu browser menyelesaikan proses instalasi...", 3000);
            } else if (res.outcome === "dismissed") {
              showToast("Pemasangan aplikasi dibatalkan.", 2500);
            } else {
              showToast("Dialog instalasi otomatis tidak dapat dibuka. Silakan ikuti petunjuk alternatif di bawah.", 3500);
              isGuideOpen = true;
              updateGuideDisplay(true);
            }
          } catch (err) {
            console.error(err);
            showToast("Terjadi kendala saat membuka dialog instalasi.", 3000);
          } finally {
            render();
          }
        } else {
          // Automatic prompt event is not available
          showToast("Pemasangan langsung satu-klik belum tersedia di browser ini. Periksa status dan petunjuk alternatif di bawah.", 3500);
          isGuideOpen = true;
          updateGuideDisplay(true);
        }
      });

      actionsRow.append(installBtn, toggleGuideBtn);
      card.append(actionsRow);

      const promptHint = createElement(
        "p",
        "pwa-prompt-hint",
        installState.canPrompt
          ? "Klik tombol di atas untuk membuka dialog pemasangan resmi dari browser Anda."
          : "Klik 'Instal Aplikasi PJOK' atau 'Petunjuk & Diagnostik' untuk melihat status sistem dan langkah pemasangan alternatif."
      );
      card.append(promptHint);

      // Audit & Diagnostics Card
      const diagCard = createElement("div", "pwa-diagnostics-card");
      const diagHeader = createElement("h4", "pwa-diagnostics-title", "Status Diagnostik PWA");
      const diagSummary = createElement("p", "pwa-diagnostics-summary", diagnostics.reason || "Pemeriksaan kesiapan sistem aplikasi dan browser:");
      diagCard.append(diagHeader, diagSummary);

      const diagList = createElement("ul", "pwa-diagnostics-list");
      diagnostics.checks.forEach((chk) => {
        const item = createElement("li", `pwa-diag-item ${chk.ok ? "is-ok" : "is-warn"}`);
        const badge = createElement("span", `pwa-diag-badge ${chk.ok ? "is-ok" : "is-warn"}`, chk.ok ? "✓ Siap" : "ℹ Info");
        const body = createElement("div", "pwa-diag-body");
        const name = createElement("strong", "pwa-diag-name", chk.label);
        const desc = createElement("span", "pwa-diag-desc", chk.detail);
        body.append(name, desc);
        item.append(badge, body);
        diagList.append(item);
      });
      diagCard.append(diagList);
      guideBox.append(diagCard);

      // Platform steps (Chrome Android, Safari iOS, Desktop)
      let selectedPlatform = platform.isIOS ? "ios" : (platform.isAndroid ? "android" : "desktop");

      const platformTabs = createElement("div", "pwa-platform-tabs");
      const tabOptions = [
        { id: "android", label: "Android (Chrome)" },
        { id: "ios", label: "iPhone / iPad (Safari)" },
        { id: "desktop", label: "Laptop / PC (Chrome/Edge)" }
      ];

      const stepsContainer = createElement("div", "pwa-steps-container");

      function renderPlatformSteps(tabId) {
        stepsContainer.replaceChildren();
        const stepsList = createElement("ul", "pwa-steps-list");

        if (tabId === "ios") {
          const s1 = createElement("li");
          s1.innerHTML = '1. Buka aplikasi ini di browser <strong>Safari</strong> (bukan Chrome di iOS).';
          const s2 = createElement("li");
          s2.innerHTML = '2. Ketuk tombol <strong>Bagikan (Share)</strong> ikon <span class="share-icon-inline">⎋</span> di bilah bawah/atas Safari.';
          const s3 = createElement("li");
          s3.innerHTML = '3. Gulir ke bawah lalu pilih menu <strong>Tambah ke Layar Utama (Add to Home Screen)</strong>.';
          const s4 = createElement("li");
          s4.innerHTML = '4. Ketuk <strong>Tambah (Add)</strong> di sudut kanan atas. Ikon aplikasi akan langsung muncul di layar utama iPhone/iPad.';
          stepsList.append(s1, s2, s3, s4);
        } else if (tabId === "android") {
          const s1 = createElement("li");
          s1.innerHTML = '1. Buka browser <strong>Chrome</strong> di ponsel Android.';
          const s2 = createElement("li");
          s2.innerHTML = '2. Ketuk tombol menu <strong>titik tiga (⋮)</strong> di sudut kanan atas layar.';
          const s3 = createElement("li");
          s3.innerHTML = '3. Pilih menu <strong>Instal aplikasi</strong> atau <strong>Tambahkan ke Layar Utama</strong>.';
          const s4 = createElement("li");
          s4.innerHTML = '4. Konfirmasi dengan memilih <strong>Instal</strong>. Aplikasi akan muncul seperti aplikasi biasa di Android Anda.';
          stepsList.append(s1, s2, s3, s4);
        } else {
          const s1 = createElement("li");
          s1.innerHTML = '1. Di browser <strong>Google Chrome</strong> atau <strong>Microsoft Edge</strong> di komputer Anda.';
          const s2 = createElement("li");
          s2.innerHTML = '2. Perhatikan ikon <strong>Instal Aplikasi</strong> di ujung kanan bilah alamat (address bar), atau klik menu titik tiga (⋮).';
          const s3 = createElement("li");
          s3.innerHTML = '3. Pilih <strong>Instal PJOK Teacher Assistant</strong> lalu konfirmasi <strong>Instal</strong>.';
          stepsList.append(s1, s2, s3);
        }
        stepsContainer.append(stepsList);
      }

      tabOptions.forEach((tab) => {
        const tabBtn = createElement(
          "button",
          `pwa-platform-tab ${selectedPlatform === tab.id ? "is-active" : ""}`,
          tab.label
        );
        tabBtn.type = "button";
        tabBtn.addEventListener("click", () => {
          selectedPlatform = tab.id;
          platformTabs.querySelectorAll(".pwa-platform-tab").forEach((btn, idx) => {
            btn.classList.toggle("is-active", tabOptions[idx].id === selectedPlatform);
          });
          renderPlatformSteps(selectedPlatform);
        });
        platformTabs.append(tabBtn);
      });

      guideBox.append(platformTabs, stepsContainer);
      renderPlatformSteps(selectedPlatform);
      card.append(guideBox);
    }

    // 3. Data Safety Reminder Notice
    const dataSafetyNotice = createElement("div", "pwa-data-notice");
    dataSafetyNotice.append(
      ICONS.database ? ICONS.database(16) : createElement("span", "", "💾"),
      document.createTextNode(
        " Instalasi tidak otomatis memindahkan data antarperangkat. Gunakan Ekspor/Impor Cadangan Data jika berpindah perangkat."
      )
    );
    card.append(dataSafetyNotice);

    target.append(card);
  }

  // --- SECTION 5: BACKUP & RESTORE + APP INFO ---
  function renderBackupSection(target) {
    const card = createElement("section", "settings-card");
    card.append(
      createElement("h2", "section-title", "Cadangan & Pemulihan Data Offline"),
      createElement(
        "p",
        "screen-copy",
        "Semua data aplikasi tersimpan di perangkat lokal Anda tanpa memerlukan koneksi internet. Lakukan export secara berkala untuk menyimpan salinan cadangan."
      )
    );

    if (Number.isInteger(state.pendingStorageChanges)) {
      card.append(createElement("p", "screen-copy",
        `Perubahan lokal menunggu sinkronisasi: ${state.pendingStorageChanges}`));
    }

    const actionsRow = createElement("div", "data-actions");

    const exportBtn = createElement("button", "primary-action compact-action");
    exportBtn.type = "button";
    exportBtn.append(ICONS.download ? ICONS.download(16) : ICONS.copy(16), document.createTextNode(" Export Cadangan (JSON)"));
    exportBtn.addEventListener("click", () => {
      if (actions?.exportData) {
        actions.exportData();
      }
    });

    const importLabel = createElement("label", "import-action");
    importLabel.append(ICONS.database(16), document.createTextNode(" Import Cadangan (JSON)"));
    const importInput = document.createElement("input");
    importInput.type = "file";
    importInput.accept = "application/json,.json";
    importInput.addEventListener("change", (e) => {
      const [file] = e.target.files;
      if (file && actions?.importData) {
        actions.importData(file);
      }
      e.target.value = "";
    });
    importLabel.append(importInput);

    actionsRow.append(exportBtn, importLabel);
    card.append(actionsRow);

    // App Information
    const infoBox = createElement("div", "app-meta-box");
    infoBox.append(
      createElement("h3", "sub-title", "Tentang Aplikasi"),
      createElement("p", "screen-copy", "PJOK Teacher Assistant • Progressive Web App"),
      createElement("p", "screen-copy", "Didesain khusus untuk mempermudah guru PJOK SD mengelola kelas, absensi cepat, materi pembelajaran lapangan, dan penilaian fisik langsung dengan satu tangan."),
      createElement("p", "screen-copy", "Status Jaringan: " + (navigator.onLine ? "🟢 Online" : "🟡 Offline (Tetap Berfungsi Penuh)"))
    );
    card.append(infoBox);

    target.append(card);
  }

  // Subscribe to beforeinstallprompt/appinstalled events so the button/state reflects immediately
  const unsubscribePwa = subscribePwaInstallState(() => {
    // If this screen instance is no longer attached in DOM, clean up listener to prevent buildup
    if (!screen.isConnected && !container.isConnected) {
      if (activeSettingsPwaUnsubscribe === unsubscribePwa) {
        activeSettingsPwaUnsubscribe = null;
      }
      unsubscribePwa();
      return;
    }
    if (activeTab === "backup") {
      render();
    }
  });
  activeSettingsPwaUnsubscribe = unsubscribePwa;

  render();
  return screen;
}
