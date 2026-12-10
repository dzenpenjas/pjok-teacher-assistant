import { COLLECTIONS, SCREENS } from "./data/schema.js";
import {
  createStudent,
  createStudentNote,
  createGrowthRecord,
  createAttendanceRecord,
  createSessionActivity
} from "./data/models.js";
import {
  importStateFromJson,
  exportStateAsJson,
  inspectBackupJson,
  generateBackupFilename,
  recordManualExport
} from "./storage/backup.js";
import {
  loadState,
  loadStateWithStatus,
  saveState,
  runSafeStartupMigration,
  setIndexedReadModel,
  stageWorkspaceCommand
} from "./storage/storage.js";
import {
  decideLegacyClaim, getLegacyClaimOffer, getWorkspaceView, getWorkspaceState,
  getWorkspaceSyncMetadata, initializeWorkspace, isLegacyWorkspaceClaimed, LOCAL_WORKSPACE_ID,
  migrateLocalStorageToIndexedDB, mutateWorkspace, recordWorkspaceExport
} from "./storage/indexed-db-storage.js";
import { supabaseConfig } from "./config/supabase.js";
import { accountWorkspaceId, createAccountController, createSupabaseAuth } from "./services/account-auth.js";
import { createCloudSync } from "./services/cloud-sync.js";
import { renderAccountScreen } from "./ui/account-screen.js";
import { clearClassWorkspaceUi } from "./ui/classes-screen.js";
import { closeWorkspaceCamera } from "./ui/camera-modal.js";
import {
  closeWorkspaceAssessmentImport,
  getActiveAssessmentImportContext,
  syncAssessmentImportContext
} from "./ui/assessment-import-modal.js";
import { executeAssessmentPackageImport } from "./services/assessment-package-service.js";
import { exportWorkspaceBackup, restoreWorkspaceBackup } from "./storage/workspace-backup.js";
import { createRepositoryContext } from "./repositories/repository-context.js";
import { SessionManager } from "./services/session-manager.js";
import { createNavigation } from "./ui/navigation.js";
import { renderScreen } from "./ui/screens.js";
import { renderStudentDetailModal } from "./ui/student-detail-modal.js";
import { createSeedData } from "./data/seed.js";
import { confirmIfDirty, showToast as showImmediateToast, showConfirmModal, showInfoModal, clearWorkspaceFeedback } from "./ui/feedback.js";
import { BATCH_STAGES, getDiagnosticStageLabel } from "./services/ai-diagnostic-service.js";
import { initPwaInstallService, isNativeAndroid } from "./services/pwa-install-service.js";

// Initialize PWA installation listeners early
if (typeof window !== "undefined" && !isNativeAndroid()) {
  try {
    initPwaInstallService();
    window.addEventListener("appinstalled", () => {
      showToast("Aplikasi PJOK berhasil dipasang di perangkat!", 3000);
    });
  } catch (pwaErr) {
    console.warn("PWA install listener gagal diinisialisasi:", pwaErr);
  }
}

const appRoot = typeof document !== "undefined" && typeof document.querySelector === "function" ? document.querySelector("#app") : null;

let startupIssue = null;
const usesIndexedDB = typeof window !== "undefined" &&
  typeof document !== "undefined" && document.defaultView === window;
let storageStarting = usesIndexedDB;
let storageStatus = "Menyiapkan penyimpanan lokal…";
const localWorkspaceSession = usesIndexedDB && !supabaseConfig.url && !supabaseConfig.publishableKey
  ? { workspaceId: LOCAL_WORKSPACE_ID, controller: new AbortController() }
  : null;
let workspaceSession = null;
let accountCandidate = null;
let accountAuth = null;
let supabaseClient = null;
let cloudSync = null;
let cloudSyncStatus = { status: "pending", pendingCount: 0, lastSyncedAt: null };
let accountState = null;
let pendingChanges = 0;
let commandEffects = null;
if (usesIndexedDB) setIndexedReadModel(null);
const initialStorageLoad = usesIndexedDB ? {} : loadStateWithStatus();
let appState = initialStorageLoad.state;
if (
  initialStorageLoad.status === "corrupt" ||
  initialStorageLoad.status === "storage_unavailable" ||
  initialStorageLoad.status === "unsupported_version" ||
  initialStorageLoad.status === "invariant_conflict"
) {
  startupIssue = {
    stage: "storage-init",
    status: initialStorageLoad.status,
    rawState: initialStorageLoad.rawState,
    invariantConflicts: initialStorageLoad.invariantConflicts || [],
    error: initialStorageLoad.error
  };
}

let repositories = null;
let sessionManager = null;
try {
  repositories = createRepositoryContext();
  sessionManager = new SessionManager(repositories.sessions);
} catch (initError) {
  console.error("[STARTUP ERROR] Gagal menginisialisasi repository/session:", initError);
  if (!startupIssue) {
    startupIssue = {
      stage: "storage-init",
      status: "repository_error",
      rawState: initialStorageLoad.rawState,
      error: initError
    };
  }
}

let activeModalStudentId = null;
let explicitSessionId = null;
let settingsActiveTab = "school-teacher";

function createUiState() {
  return {
    classes: {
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
    },
    session: {
      activeTab: "attendance",
      activeAssessmentDefinitionId: null,
      lastCapturedStopwatchTime: null
    }
  };
}

let uiState = createUiState();

// Export and expose actions globally early so external/test environments have access
export let actions = {};
if (typeof window !== "undefined") {
  window.actions = actions;
}
if (typeof globalThis !== "undefined") {
  globalThis.actions = actions;
}

function isKnownScreen(screenId) {
  return Object.values(SCREENS).includes(screenId);
}

function setScreen(screenId) {
  if (!confirmIfDirty()) {
    return;
  }
  const nextScreen = isKnownScreen(screenId) ? screenId : SCREENS.dashboard;
  if (nextScreen !== SCREENS.classes && nextScreen !== SCREENS.masterData) {
    closeWorkspaceAssessmentImport();
  }
  const latestState = loadState();
  const saveResult = saveState(
    {
      ...latestState,
      currentScreen: nextScreen
    },
    Number.isFinite(Number(latestState?._storageRevision))
      ? { expectedRevision: latestState._storageRevision }
      : {}
  );
  if (saveResult && saveResult.success === false) {
    appState = { ...saveResult, currentScreen: nextScreen };
    showToast("Gagal menyimpan posisi layar ke penyimpanan lokal.", 3000);
  } else {
    appState = saveResult;
  }
  renderApp();
}

function refreshState() {
  appState = loadState();
  syncSessionPointer();
  renderApp();
}

function syncSessionPointer() {
  const session = sessionManager.getResumeCandidate();
  const activeSessionId = session ? session.id : null;
  const latestState = loadState();

  if (latestState.activeSessionId !== activeSessionId) {
    const saved = saveState(
      {
        ...latestState,
        activeSessionId
      },
      Number.isFinite(Number(latestState?._storageRevision))
        ? { expectedRevision: latestState._storageRevision }
        : {}
    );
    appState = saved && saved.success !== false ? saved : latestState;
  }
}

function getSessionContext() {
  if (explicitSessionId === "new-session") {
    return {
      session: null,
      className: "",
      statusLabel: "",
      resumeAvailable: false
    };
  }

  let session = null;
  if (explicitSessionId) {
    session = repositories.sessions.findById(explicitSessionId);
  }
  if (!session) {
    session = sessionManager.getResumeCandidate() || repositories.sessions.findAll().at(-1) || null;
  }
  const classRoom = session
    ? appState.classes.find((item) => item.id === session.classId) || null
    : null;

  return {
    session,
    className: classRoom ? classRoom.name : "",
    statusLabel: session ? session.status : "",
    resumeAvailable: Boolean(session && (session.status === "active" || session.status === "paused"))
  };
}

function checkRecordEdit(record, expected) {
  if (!expected) return;
  if (Object.keys(expected).some((field) =>
    JSON.stringify(record?.[field]) !== JSON.stringify(expected[field])
  )) {
    const error = new Error("Data sudah diubah sejak formulir dibuka. Muat ulang data sebelum menyimpan.");
    error.code = "RECORD_EDIT_CONFLICT";
    throw error;
  }
}

function createCrudActions() {
  const commands = {
    // MODAL DIALOG
    openStudentDetail: (studentId) => {
      activeModalStudentId = studentId;
      renderApp();
    },
    closeStudentDetail: () => {
      activeModalStudentId = null;
      renderApp();
    },

    // FIRST RUN & SETUP ACTIONS
    completeFirstRunSetup: (vals = {}) => {
      if (vals.schoolName && vals.schoolName.trim()) {
        const res = repositories.schools.save({
          name: vals.schoolName.trim(),
          address: (vals.schoolAddress || "").trim(),
          phone: (vals.schoolPhone || "").trim()
        });
        if (res && res.success === false) {
          showToast("Gagal menyimpan profil sekolah. Periksa penyimpanan browser.", 3500);
          return { success: false, error: res.error };
        }
      }
      if (vals.teacherName && vals.teacherName.trim()) {
        const res = repositories.teachers.save({
          name: vals.teacherName.trim(),
          employeeNumber: (vals.employeeNumber || "").trim(),
          phone: (vals.teacherPhone || "").trim()
        });
        if (res && res.success === false) {
          showToast("Gagal menyimpan profil guru. Periksa penyimpanan browser.", 3500);
          return { success: false, error: res.error };
        }
      }

      let activeYear = repositories.academicYears.findAll()[0];
      if (!activeYear) {
        const res = repositories.academicYears.create({
          name: (vals.academicYearName || "2026/2027").trim(),
          isActive: true
        });
        if (res && res.success === false) {
          showToast("Gagal menyimpan tahun ajaran awal.", 3500);
          return { success: false, error: res.error };
        }
        activeYear = res?.data || (Array.isArray(res) ? res.at(-1) : res);
      } else if (vals.academicYearName && vals.academicYearName.trim()) {
        const res = repositories.academicYears.update(activeYear.id, {
          ...activeYear,
          name: vals.academicYearName.trim(),
          isActive: true
        });
        if (res && res.success === false) {
          showToast("Gagal memperbarui tahun ajaran.", 3500);
          return { success: false, error: res.error };
        }
      }

      let activeSemester = repositories.semesters.findAll()[0];
      if (!activeSemester) {
        const res = repositories.semesters.create({
          name: (vals.semesterName || "Semester 1").trim(),
          academicYearId: activeYear ? activeYear.id : "",
          isActive: true
        });
        if (res && res.success === false) {
          showToast("Gagal menyimpan semester awal.", 3500);
          return { success: false, error: res.error };
        }
        activeSemester = res?.data || (Array.isArray(res) ? res.at(-1) : res);
      } else {
        const res = repositories.semesters.update(activeSemester.id, {
          ...activeSemester,
          name: (vals.semesterName && vals.semesterName.trim()) ? vals.semesterName.trim() : activeSemester.name,
          academicYearId: activeYear ? activeYear.id : activeSemester.academicYearId,
          isActive: true
        });
        if (res && res.success === false) {
          showToast("Gagal memperbarui semester.", 3500);
          return { success: false, error: res.error };
        }
      }

      const latestState = loadState();
      const saved = saveState(
        {
          ...latestState,
          activeAcademicYearId: activeYear?.id || null,
          activeSemesterId: activeSemester?.id || null,
          currentScreen: SCREENS.dashboard
        },
        Number.isFinite(Number(latestState?._storageRevision))
          ? { expectedRevision: latestState._storageRevision }
          : {}
      );
      if (saved && saved.success === false) {
        showToast("Gagal menyelesaikan penyiapan awal. Data gagal disimpan.", 3500);
        return { success: false, error: saved.error };
      }
      appState = saved;
      refreshState();
      return { success: true, error: null };
    },

    loadDemoData: () => {
      const seed = createSeedData();
      const latestState = loadState();
      if (usesIndexedDB && Object.values(COLLECTIONS).some((collection) => latestState[collection].length)) {
        const error = new Error("Data demo hanya dapat dimuat pada workspace baru.");
        showToast(error.message);
        return { success: false, error };
      }
      const saved = saveState(
        {
          ...latestState,
          ...seed,
          activeAcademicYearId: seed.academicYears[0]?.id || null,
          activeSemesterId: seed.semesters[0]?.id || null,
          currentScreen: SCREENS.dashboard
        },
        { force: true }
      );
      if (saved && saved.success === false) {
        showToast("Gagal memuat data demo ke penyimpanan lokal.", 3500);
        return { success: false, error: saved.error };
      }
      appState = saved;
      refreshState();
      return { success: true, error: null };
    },

    // SESSION SELECTION & LAUNCHER
    selectSession: (sessionId) => {
      explicitSessionId = sessionId;
      setScreen(SCREENS.session);
    },

    startSessionForClass: (classId, overrides = {}) => {
      const existingForClass = repositories.sessions.findByClass(classId);
      const activeForClass = existingForClass.find((s) => s.status === "active");
      if (activeForClass) {
        explicitSessionId = activeForClass.id;
        refreshState();
        setScreen(SCREENS.session);
        return;
      }
      
      const pausedForClass = existingForClass.find((s) => s.status === "paused");
      if (pausedForClass) {
        const currentActive = sessionManager.getActiveSession();
        if (currentActive && currentActive.classId !== classId && (currentActive.status === "active" || currentActive.status === "paused")) {
          const currentClassObj = (appState.classes || []).find((c) => c.id === currentActive.classId);
          const targetClassObj = (appState.classes || []).find((c) => c.id === classId);
          const currentName = currentClassObj ? currentClassObj.name : "sebelumnya";
          const targetName = targetClassObj ? targetClassObj.name : "baru";

          const proceed = window.confirm(
            `Anda sedang memiliki sesi mengajar aktif untuk Kelas ${currentName}.\n\n` +
            `Lanjutkan sesi untuk Kelas ${targetName}?\n` +
            `Sesi Kelas ${currentName} akan otomatis dijeda (pause).`
          );
          if (!proceed) {
            return;
          }
        }

        let resumed = null;
        try {
          resumed = sessionManager.resumeSession(pausedForClass.id);
        } catch (resumeErr) {
          showToast(resumeErr?.message || "Sesi gagal dilanjutkan. Periksa penyimpanan lokal.", 3500);
          return { success: false, error: resumeErr };
        }
        if (!resumed || resumed.status !== "active") {
          showToast("Sesi gagal dilanjutkan. Silakan coba kembali.", 3500);
          return { success: false, error: new Error("Sesi gagal dilanjutkan.") };
        }
        explicitSessionId = resumed.id;
        refreshState();
        setScreen(SCREENS.session);
        return;
      }


      // 2. If another class has an active session, prompt teacher before auto-pausing
      const currentActive = sessionManager.getResumeCandidate();
      if (currentActive && currentActive.classId !== classId && (currentActive.status === "active" || currentActive.status === "paused")) {
        const currentClassObj = (appState.classes || []).find((c) => c.id === currentActive.classId);
        const targetClassObj = (appState.classes || []).find((c) => c.id === classId);
        const currentName = currentClassObj ? currentClassObj.name : "sebelumnya";
        const targetName = targetClassObj ? targetClassObj.name : "baru";

        const proceed = window.confirm(
          `Anda sedang memiliki sesi mengajar aktif untuk Kelas ${currentName}.\n\n` +
          `Mulai sesi untuk Kelas ${targetName}?\n` +
          `Sesi Kelas ${currentName} akan otomatis dijeda (pause) dan dapat dilanjutkan kembali kapan saja.`
        );
        if (!proceed) {
          return;
        }
      }

      const existingSessionsForClass = repositories.sessions.findByClass(classId);
      const nextNum = existingSessionsForClass.length + 1;
      const today = new Date().toISOString().slice(0, 10);
      const school = repositories.schools.get();
      const teacher = repositories.teachers.get();
      const academicYear = appState.academicYears.find((y) => y.id === appState.activeAcademicYearId) || appState.academicYears[0];
      const semester = appState.semesters.find((s) => s.id === appState.activeSemesterId) || appState.semesters[0];

      let newSession = null;
      try {
        newSession = sessionManager.createSession(
          {
            schoolId: school?.id || "",
            teacherId: teacher?.id || "",
            academicYearId: academicYear?.id || "",
            semesterId: semester?.id || "",
            classId,
            sessionNumber: nextNum,
            date: today,
            startTime: overrides.startTime || "07:30",
            topic: overrides.topic || `Pertemuan PJOK Ke-${nextNum}`,
            material: overrides.material || "Praktik Kebugaran & Gerak Dasar",
            location: overrides.location || "Lapangan Utama",
            weather: overrides.weather || "Cerah"
          },
          { startImmediately: true, autoPauseOther: true }
        );
      } catch (sessionErr) {
        showToast(sessionErr?.message || "Gagal memulai sesi mengajar baru.", 3500);
        return { success: false, error: sessionErr };
      }

      if (newSession) {
        explicitSessionId = newSession.id;
        loadDefaultActivitiesForSession(newSession.id);
      }
      refreshState();
      setScreen(SCREENS.session);
    },

    quickStartClassSession: (classId, overrides = {}) => {
      return actions.startSessionForClass(classId, overrides);
    },

    // SINGLETON PROFILES
    saveSchool: (input) => {
      const res = repositories.schools.save(input);
      if (res && res.success === false) {
        showToast("Gagal menyimpan profil sekolah. Periksa ruang penyimpanan.", 3500);
        return { success: false, data: null, error: res.error };
      }
      refreshState();
      return { success: true, data: res?.data || res, error: null };
    },
    saveSchoolProfile: (input, expected) => {
      const existing = repositories.schools.get();
      checkRecordEdit(existing, expected);
      if (expected && Object.keys(input).length === 0) return { success: true, data: existing };
      const res = repositories.schools.save(input);
      if (res && res.success === false) {
        showToast("Gagal menyimpan profil sekolah. Periksa ruang penyimpanan.", 3500);
        return { success: false, data: null, error: res.error };
      }
      refreshState();
      return { success: true, data: res?.data || res, error: null };
    },
    saveTeacher: (input) => {
      const res = repositories.teachers.save(input);
      if (res && res.success === false) {
        showToast("Gagal menyimpan profil guru. Periksa ruang penyimpanan.", 3500);
        return { success: false, data: null, error: res.error };
      }
      refreshState();
      return { success: true, data: res?.data || res, error: null };
    },
    saveTeacherProfile: (input, expected) => {
      const existing = repositories.teachers.get();
      checkRecordEdit(existing, expected);
      if (expected && Object.keys(input).length === 0) return { success: true, data: existing };
      const res = repositories.teachers.save(input);
      if (res && res.success === false) {
        showToast("Gagal menyimpan profil guru. Periksa ruang penyimpanan.", 3500);
        return { success: false, data: null, error: res.error };
      }
      refreshState();
      return { success: true, data: res?.data || res, error: null };
    },

    // MASTER DATA ACTIONS
    createSchool: (input) => {
      const res = repositories.schools.save(input);
      if (res && res.success === false) {
        showToast("Gagal menyimpan profil sekolah.", 3500);
        return { success: false, data: null, error: res.error };
      }
      refreshState();
      return { success: true, data: res?.data || res, error: null };
    },
    updateSchool: (id, input, expected) => {
      if (expected) checkRecordEdit(repositories.schools.get(), { ...expected, id });
      const res = repositories.schools.save(input);
      if (res && res.success === false) {
        showToast("Gagal memperbarui profil sekolah.", 3500);
        return { success: false, data: null, error: res.error };
      }
      refreshState();
      return { success: true, data: res?.data || res, error: null };
    },
    deleteSchool: () => {
      showToast("Data sekolah merupakan profil utama dan tidak dapat dihapus.", 3000);
      return { success: false, error: new Error("Profil sekolah tidak dapat dihapus.") };
    },
    createTeacher: (input) => {
      const res = repositories.teachers.save(input);
      if (res && res.success === false) {
        showToast("Gagal menyimpan profil guru.", 3500);
        return { success: false, data: null, error: res.error };
      }
      refreshState();
      return { success: true, data: res?.data || res, error: null };
    },
    updateTeacher: (id, input, expected) => {
      if (expected) checkRecordEdit(repositories.teachers.get(), { ...expected, id });
      const res = repositories.teachers.save(input);
      if (res && res.success === false) {
        showToast("Gagal memperbarui profil guru.", 3500);
        return { success: false, data: null, error: res.error };
      }
      refreshState();
      return { success: true, data: res?.data || res, error: null };
    },
    deleteTeacher: () => {
      showToast("Data guru merupakan profil utama dan tidak dapat dihapus.", 3000);
      return { success: false, error: new Error("Profil guru tidak dapat dihapus.") };
    },
    createAcademicYear: (input) => {
      const res = repositories.academicYears.create(input);
      if (res && res.success === false) {
        showToast("Gagal menyimpan tahun ajaran.", 3500);
        return { success: false, data: null, error: res.error };
      }
      const newYear = res?.data || (Array.isArray(res) ? res.at(-1) : res);
      refreshState();
      return { success: true, data: newYear, error: null };
    },
    updateAcademicYear: (id, input, expected) => {
      if (expected) checkRecordEdit(repositories.academicYears.findById(id), { ...expected, id });
      const res = repositories.academicYears.update(id, input);
      if (res && res.success === false) {
        showToast("Gagal memperbarui tahun ajaran.", 3500);
        return { success: false, error: res.error };
      }
      refreshState();
      return { success: true, error: null };
    },
    setActiveAcademicYear: (id) => {
      const res = repositories.academicYears.setActive(id);
      if (res && res.success === false) {
        showToast(res.error?.message || "Gagal mengaktifkan tahun ajaran.", 3500);
        return { success: false, data: null, error: res.error };
      }
      refreshState();
      return { success: true, data: res?.data || res, error: null };
    },
    deleteAcademicYear: (id) => {
      if (window.confirm("Hapus tahun ajaran ini?")) {
        const res = repositories.academicYears.delete(id);
        if (res && res.success === false) {
          showToast("Gagal menghapus tahun ajaran.", 3500);
          return { success: false, error: res.error };
        }
        refreshState();
        return { success: true, error: null };
      }
      return { success: false, cancelled: true, error: null };
    },
    createSemester: (input) => {
      const activeYear = repositories.academicYears.getActive();
      if (!activeYear) {
        showToast("Tambahkan Tahun Ajaran terlebih dahulu.", 3000);
        return { success: false, data: null, error: new Error("Tahun ajaran aktif belum tersedia.") };
      }

      const res = repositories.semesters.create({
        ...input,
        academicYearId: activeYear.id,
        isActive: input?.isActive !== undefined ? Boolean(input.isActive) : !appState.activeSemesterId
      });
      if (res && res.success === false) {
        showToast("Gagal menyimpan semester.", 3500);
        return { success: false, data: null, error: res.error };
      }
      const newSemester = res?.data || (Array.isArray(res) ? res.at(-1) : res);
      refreshState();
      return { success: true, data: newSemester, error: null };
    },
    updateSemester: (id, input, expected) => {
      if (expected) checkRecordEdit(repositories.semesters.findById(id), { ...expected, id });
      const res = repositories.semesters.update(id, input);
      if (res && res.success === false) {
        showToast("Gagal memperbarui semester.", 3500);
        return { success: false, error: res.error };
      }
      refreshState();
      return { success: true, error: null };
    },
    setActiveSemester: (id) => {
      const res = repositories.semesters.setActive(id);
      if (res && res.success === false) {
        showToast(res.error?.message || "Gagal mengaktifkan semester.", 3500);
        return { success: false, data: null, error: res.error };
      }
      refreshState();
      return { success: true, data: res?.data || res, error: null };
    },
    deleteSemester: (id) => {
      if (window.confirm("Hapus semester ini?")) {
        const res = repositories.semesters.delete(id);
        if (res && res.success === false) {
          showToast("Gagal menghapus semester.", 3500);
          return { success: false, error: res.error };
        }
        refreshState();
        return { success: true, error: null };
      }
      return { success: false, cancelled: true, error: null };
    },
    createClass: (input) => {
      const name = String(input?.name || "").trim();
      if (!name) {
        const error = new Error("Nama kelas tidak boleh kosong.");
        return { success: false, data: null, error };
      }
      const rawGrade = String(input.grade ?? input.gradeLevel ?? "").trim();
      const gradeNum = parseInt(rawGrade, 10);
      if (isNaN(gradeNum) || gradeNum < 1 || gradeNum > 6) {
        const error = new Error("Tingkat kelas harus berada pada rentang 1–6.");
        return { success: false, data: null, error };
      }
      const payload = {
        ...input,
        name,
        grade: String(gradeNum),
        gradeLevel: String(gradeNum),
        homeroomTeacher: String(input.homeroomTeacher || "").trim(),
        academicYear: String(input.academicYear || "").trim(),
        status: input.status || "active"
      };
      const result = repositories.classes.create(payload);
      const isSuccess = Boolean(result && (result.success !== false));
      if (!isSuccess) {
        return {
          success: false,
          data: null,
          error: result?.error || new Error("Gagal menyimpan data kelas.")
        };
      }
      refreshState();
      return {
        success: true,
        data: result?.data || result,
        error: null
      };
    },
    updateClass: (id, input, expected) => {
      const targetClass = repositories.classes.findById(id);
      if (!targetClass) {
        const error = new Error("Kelas tidak ditemukan.");
        return { success: false, data: null, error };
      }
      checkRecordEdit(targetClass, expected);
      if (expected && Object.keys(input).length === 0) return { success: true, data: targetClass };
      const name = String(input?.name || "").trim();
      if ((!expected || input.name !== undefined) && !name) {
        const error = new Error("Nama kelas tidak boleh kosong.");
        return { success: false, data: null, error };
      }
      const gradeChanged = input.grade !== undefined || input.gradeLevel !== undefined;
      const gradeNum = parseInt(String(input.grade ?? input.gradeLevel ?? "").trim(), 10);
      if ((!expected || gradeChanged) && (isNaN(gradeNum) || gradeNum < 1 || gradeNum > 6)) {
        const error = new Error("Tingkat kelas harus berada pada rentang 1–6.");
        return { success: false, data: null, error };
      }
      const payload = {
        ...input,
        ...(input.name !== undefined && { name }),
        ...(gradeChanged && { grade: String(gradeNum), gradeLevel: String(gradeNum) }),
        ...(input.homeroomTeacher !== undefined && { homeroomTeacher: String(input.homeroomTeacher).trim() }),
        ...(input.academicYear !== undefined && { academicYear: String(input.academicYear).trim() })
      };
      const result = repositories.classes.update(id, payload);
      const isSuccess = Boolean(result && (result.success !== false));
      if (!isSuccess) {
        return {
          success: false,
          data: null,
          error: result?.error || new Error("Gagal memperbarui data kelas.")
        };
      }
      refreshState();
      return {
        success: true,
        data: result?.data || result,
        error: null
      };
    },
    archiveClass: (id) => {
      const targetClass = repositories.classes.findById(id);
      if (!targetClass) {
        return { success: false, data: null, error: new Error("Kelas tidak ditemukan.") };
      }
      const result = repositories.classes.archiveClass(id);
      const isSuccess = Boolean(result && (result.success !== false));
      if (!isSuccess) {
        return {
          success: false,
          data: null,
          error: result?.error || new Error("Gagal mengarsipkan kelas.")
        };
      }
      refreshState();
      return {
        success: true,
        data: result.data,
        error: null
      };
    },
    restoreClass: (id) => {
      const targetClass = repositories.classes.findById(id);
      if (!targetClass) {
        return { success: false, data: null, error: new Error("Kelas tidak ditemukan.") };
      }
      const result = repositories.classes.restoreClass(id);
      const isSuccess = Boolean(result && (result.success !== false));
      if (!isSuccess) {
        return {
          success: false,
          data: null,
          error: result?.error || new Error("Gagal memulihkan kelas.")
        };
      }
      refreshState();
      return {
        success: true,
        data: result.data,
        error: null
      };
    },
    deleteClass: (id, skipConfirm = false) => {
      const targetClass = repositories.classes.findById(id);
      if (!targetClass) {
        return { success: false, cancelled: false, data: null, error: new Error("Kelas tidak ditemukan.") };
      }
      const classStudents = repositories.students.findByClass(id);
      if (!skipConfirm) {
        const msg = `Hapus kelas "${targetClass.name}" permanen?\n\n` +
          `Terdapat ${classStudents.length} siswa di kelas ini.\n\n` +
          `PERINGATAN: Tindakan ini permanen dan tidak dapat dibatalkan. Seluruh data siswa, sesi, absensi, asesmen, riwayat pertumbuhan, observasi, dan laporan eksklusif milik kelas ini akan dihapus. Lanjutkan?`;
        if (!window.confirm(msg)) {
          return { success: false, cancelled: true, data: null, error: null };
        }
      }
      const result = repositories.classes.deleteCascade(id);
      const isSuccess = Boolean(result && (result.success !== false));
      if (!isSuccess) {
        return {
          success: false,
          cancelled: false,
          data: null,
          error: result?.error || new Error("Gagal menghapus kelas.")
        };
      }
      refreshState();
      return {
        success: true,
        cancelled: false,
        data: result.data || targetClass,
        error: null
      };
    },
    createTag: (input) => {
      const res = repositories.tags.create(input);
      if (res && res.success === false) {
        showToast("Gagal menyimpan tag siswa.", 3500);
        return { success: false, error: res.error };
      }
      refreshState();
      return { success: true, data: res.at(-1), error: null };
    },
    updateTag: (id, input, expected) => {
      if (expected) checkRecordEdit(repositories.tags.findById(id), { ...expected, id });
      const res = repositories.tags.update(id, input);
      if (res && res.success === false) {
        showToast("Gagal memperbarui tag siswa.", 3500);
        return { success: false, error: res.error };
      }
      refreshState();
      return { success: true, error: null };
    },
    deleteTag: (id) => {
      if (window.confirm("Hapus tag ini?")) {
        const res = repositories.tags.delete(id);
        if (res && res.success === false) {
          showToast("Gagal menghapus tag siswa.", 3500);
          return { success: false, error: res.error };
        }
        refreshState();
        return { success: true, error: null };
      }
      return { success: false, cancelled: true, error: null };
    },
    createStudent: (input) => {
      const state = repositories.students.loadState();
      const student = createStudent({
        ...input,
        tagIds: input.tagId ? [input.tagId] : (Array.isArray(input.tagIds) ? input.tagIds : [])
      });

      const nextStudents = [...(state.students || []), student];
      const nextNotes = [...(state.studentNotes || [])];
      const nextGrowth = [...(state.growthRecords || [])];

      if (input.noteText) {
        const note = createStudentNote({
          studentId: student.id,
          text: input.noteText
        });
        nextNotes.push(note);
        student.noteIds = [note.id];
      }

      if (input.heightCm || input.weightKg) {
        const growth = createGrowthRecord({
          studentId: student.id,
          date: new Date().toISOString().slice(0, 10),
          heightCm: input.heightCm || "",
          weightKg: input.weightKg || "",
          note: "Pengukuran awal siswa"
        });
        nextGrowth.push(growth);
      }

      const saveResult = repositories.students.saveState({
        ...state,
        students: nextStudents,
        studentNotes: nextNotes,
        growthRecords: nextGrowth
      });

      if (saveResult && saveResult.success === false) {
        return {
          success: false,
          data: null,
          error: saveResult.error || new Error("Gagal menyimpan data siswa ke Local Storage.")
        };
      }

      refreshState();
      return {
        success: true,
        data: student,
        error: null
      };
    },
    batchCreateStudents: (studentsList = []) => {
      if (!Array.isArray(studentsList) || studentsList.length === 0) {
        return {
          success: true,
          created: [],
          error: null
        };
      }
      const state = repositories.students.loadState();
      const currentStudents = [...(state.students || [])];
      const createdList = [];

      for (const input of studentsList) {
        if (!input || !input.name) continue;
        const student = createStudent({
          name: input.name,
          studentNumber: input.studentNumber || "",
          gender: input.gender || "",
          birthDate: input.birthDate || "",
          classId: input.classId || ""
        });

        currentStudents.push(student);
        createdList.push(student);
      }

      const saveResult = repositories.students.saveState({
        ...state,
        students: currentStudents
      });

      if (saveResult && saveResult.success === false) {
        return {
          success: false,
          created: [],
          error: saveResult.error || new Error("Gagal menyimpan batch siswa ke Local Storage.")
        };
      }

      refreshState();
      return {
        success: true,
        created: createdList,
        error: null
      };
    },
    updateStudent: (id, input, expected) => {
      const state = repositories.students.loadState();
      const studentIndex = (state.students || []).findIndex((s) => s.id === id);
      if (studentIndex === -1) {
        return {
          success: false,
          data: null,
          error: new Error("Siswa tidak ditemukan.")
        };
      }

      const existing = state.students[studentIndex];
      checkRecordEdit(existing, expected);
      if (expected && Object.keys(input).length === 0) return { success: true, data: existing };
      const normalized = createStudent({ ...existing, ...input, id, createdAt: existing.createdAt });
      const changedFields = Object.keys(input).filter((key) =>
        Object.hasOwn(normalized, key) && !["id", "createdAt", "updatedAt"].includes(key)
      );
      const updatedStudent = {
        ...existing,
        ...Object.fromEntries(changedFields.map((key) => [key, normalized[key]])),
        updatedAt: normalized.updatedAt
      };

      const nextStudents = [...state.students];
      nextStudents[studentIndex] = updatedStudent;

      const saveResult = repositories.students.saveState({
        ...state,
        students: nextStudents
      });

      if (saveResult && saveResult.success === false) {
        return {
          success: false,
          data: null,
          error: saveResult.error || new Error("Gagal memperbarui data siswa ke Local Storage.")
        };
      }

      refreshState();
      return {
        success: true,
        data: updatedStudent,
        error: null
      };
    },
    deleteStudent: (id, skipConfirm = false) => {
      const student = repositories.students.findById(id);
      if (!student) {
        return { success: false, cancelled: false, data: null, error: new Error("Siswa tidak ditemukan.") };
      }

      if (!skipConfirm) {
        const studentName = student?.name ? `"${student.name}"` : "siswa ini";
        const msg = `Hapus ${studentName}?\n\n` +
          `Seluruh riwayat absensi, hasil tes penilaian fisik, grafik pertumbuhan, draf laporan, dan observasi siswa ini akan dihapus secara permanen. Lanjutkan?`;
        if (typeof window !== "undefined" && typeof window.confirm === "function") {
          if (!window.confirm(msg)) {
            return { success: false, cancelled: true, data: null, error: null };
          }
        }
      }

      if (activeModalStudentId === id) {
        activeModalStudentId = null;
      }

      const result = repositories.students.deleteCascade(id);
      const isSuccess = Boolean(result && (result.success !== false));
      if (!isSuccess) {
        return {
          success: false,
          cancelled: false,
          data: null,
          error: result?.error || new Error("Gagal menghapus siswa.")
        };
      }
      refreshState();
      return {
        success: true,
        cancelled: false,
        data: result.data || student,
        error: null
      };
    },

    // ATTENDANCE ACTIONS
    setAttendanceStatus: (studentId, status) => {
      const sessionContext = getSessionContext();
      const session = sessionContext.session;
      if (!session || sessionManager.isReadOnly(session)) {
        return { success: false, error: new Error("Sesi tidak aktif atau hanya baca.") };
      }

      const existing = repositories.attendanceRecords.findBySessionAndStudent(session.id, studentId);
      const payload = {
        sessionId: session.id,
        studentId,
        status,
        recordedAt: new Date().toISOString()
      };

      const res = existing
        ? repositories.attendanceRecords.update(existing.id, payload)
        : repositories.attendanceRecords.create(payload);

      if (res && res.success === false) {
        showToast("Gagal menyimpan presensi siswa. Periksa penyimpanan lokal.", 3500);
        return { success: false, error: res.error || new Error("Gagal menyimpan presensi siswa.") };
      }

      refreshState();
      return { success: true, error: null };
    },

    markAllPresent: (sessionId) => {
      const session = repositories.sessions.findById(sessionId) || getSessionContext().session;
      if (!session || sessionManager.isReadOnly(session)) {
        return { success: false, error: new Error("Sesi tidak aktif atau hanya baca.") };
      }

      const latestState = loadState();
      const classStudents = (latestState.students || []).filter((s) => s.classId === session.classId);
      const now = new Date().toISOString();
      const nextRecords = [...(latestState.attendanceRecords || [])];

      classStudents.forEach((student) => {
        const idx = nextRecords.findIndex(
          (r) => r.sessionId === session.id && r.studentId === student.id
        );
        if (idx >= 0) {
          nextRecords[idx] = createAttendanceRecord({
            ...nextRecords[idx],
            id: nextRecords[idx].id,
            createdAt: nextRecords[idx].createdAt,
            status: "present",
            recordedAt: now
          });
        } else {
          nextRecords.push(
            createAttendanceRecord({
              sessionId: session.id,
              studentId: student.id,
              status: "present",
              recordedAt: now
            })
          );
        }
      });

      const saveResult = saveState(
        {
          ...latestState,
          attendanceRecords: nextRecords
        },
        Number.isFinite(Number(latestState?._storageRevision))
          ? { expectedRevision: latestState._storageRevision }
          : {}
      );

      if (saveResult && saveResult.success === false) {
        showToast("Gagal menyimpan presensi massal. Periksa penyimpanan lokal.", 3500);
        return { success: false, error: saveResult.error || new Error("Gagal menyimpan presensi massal.") };
      }

      refreshState();
      return { success: true, error: null };
    },

    // ACTIVITY & TIMER ACTIONS
    loadDefaultActivities: (sessionId) => {
      const session = repositories.sessions.findById(sessionId);
      if (!session || sessionManager.isReadOnly(session)) {
        return { success: false, error: new Error("Sesi tidak dapat diubah.") };
      }
      const res = loadDefaultActivitiesForSession(sessionId);
      if (res && res.success === false) {
        showToast("Gagal memuat aktivitas standar.", 3500);
        return res;
      }
      refreshState();
      return { success: true, error: null };
    },
    createSessionActivity: (input) => {
      if (input.sessionId) {
        const session = repositories.sessions.findById(input.sessionId);
        if (session && sessionManager.isReadOnly(session)) {
          return { success: false, error: new Error("Sesi hanya baca.") };
        }
      }
      const res = repositories.sessionActivities.create(input);
      if (res && res.success === false) {
        showToast("Gagal menyimpan aktivitas sesi.", 3500);
        return { success: false, error: res.error };
      }
      refreshState();
      return { success: true, data: res.at(-1), error: null };
    },
    updateSessionActivity: (id, input, expected) => {
      const activity = repositories.sessionActivities.findById(id);
      checkRecordEdit(activity, expected);
      if (activity && activity.sessionId) {
        const session = repositories.sessions.findById(activity.sessionId);
        if (session && sessionManager.isReadOnly(session)) {
          return { success: false, error: new Error("Sesi hanya baca.") };
        }
      }
      const protectedInput = { ...input };
      delete protectedInput.sessionId;
      const res = repositories.sessionActivities.update(id, protectedInput);
      if (res && res.success === false) {
        showToast("Gagal memperbarui aktivitas sesi.", 3500);
        return { success: false, error: res.error };
      }
      refreshState();
      return { success: true, error: null };
    },
    deleteSessionActivity: (id) => {
      const activity = repositories.sessionActivities.findById(id);
      if (activity && activity.sessionId) {
        const session = repositories.sessions.findById(activity.sessionId);
        if (session && sessionManager.isReadOnly(session)) {
          return { success: false, error: new Error("Sesi hanya baca.") };
        }
      }
      const res = repositories.sessionActivities.delete(id);
      if (res && res.success === false) {
        showToast("Gagal menghapus aktivitas sesi.", 3500);
        return { success: false, error: res.error };
      }
      refreshState();
      return { success: true, error: null };
    },

    // ASSESSMENT ACTIONS
    createAssessmentDefinition: (input) => {
      const res = repositories.assessmentDefinitions.create(input);
      if (res && res.success === false) {
        showToast("Gagal menyimpan instrumen asesmen.", 3500);
        return null;
      }
      refreshState();
      return Array.isArray(res) ? res.at(-1) : res;
    },
    updateAssessmentDefinition: (id, input, expected) => {
      if (expected) checkRecordEdit(repositories.assessmentDefinitions.findById(id), { ...expected, id });
      const res = repositories.assessmentDefinitions.update(id, input);
      if (res && res.success === false) {
        showToast("Gagal memperbarui instrumen asesmen.", 3500);
        return { success: false, error: res.error };
      }
      refreshState();
      return { success: true, error: null };
    },
    deleteAssessmentDefinition: (id) => {
      if (window.confirm("Hapus definisi tes/penilaian ini?")) {
        const res = repositories.assessmentDefinitions.delete(id);
        if (res && res.success === false) {
          showToast("Gagal menghapus instrumen asesmen.", 3500);
          return { success: false, error: res.error };
        }
        refreshState();
        return { success: true, error: null };
      }
      return { success: false, cancelled: true, error: null };
    },
    createAssessmentSession: (input) => {
      if (input.sessionId) {
        const session = repositories.sessions.findById(input.sessionId);
        if (!session || sessionManager.isReadOnly(session)) {
          return null;
        }
      }

      let rubricSnapshot = input && input.rubricSnapshot && input.rubricSnapshot.levels && input.rubricSnapshot.levels.length > 0
        ? input.rubricSnapshot
        : { scale: 0, levels: [] };

      if ((!rubricSnapshot.levels || rubricSnapshot.levels.length === 0) && input && input.definitionId) {
        const definition = repositories.assessmentDefinitions.findById(input.definitionId) || (appState.assessmentDefinitions || []).find((d) => d.id === input.definitionId);
        if (definition && definition.method === "rubric") {
          rubricSnapshot = {
            scale: Number(definition.rubricScale) || 5,
            levels: Array.isArray(definition.rubricLevels)
              ? definition.rubricLevels.map((level) => ({
                  level: level.level,
                  label: level.label,
                  desc: level.desc
                }))
              : []
          };
        }
      }

      const res = repositories.assessmentSessions.create({
        ...input,
        rubricSnapshot
      });
      if (res && res.success === false) {
        showToast("Gagal membuat sesi asesmen. Periksa ruang penyimpanan.", 3500);
        return null;
      }
      refreshState();
      return Array.isArray(res) ? res.at(-1) : res;
    },
    batchImportAssessmentPackage: ({ packageData = null, targetClassId = null, newDefinitions = [], newSessions = [] }) => {
      const latestState = loadState();
      let defsToAdd = Array.isArray(newDefinitions) ? newDefinitions : [];
      let sessionsToAdd = Array.isArray(newSessions) ? newSessions : [];
      let importedResults = [];

      if (targetClassId) {
        const classExists = (latestState.classes || []).some((c) => c.id === targetClassId);
        if (!classExists) {
          showToast("Kelas tujuan tidak ditemukan atau telah dihapus.", 3500);
          return {
            success: false,
            error: new Error("Kelas tujuan tidak ditemukan atau telah dihapus.")
          };
        }
      }

      if (packageData && targetClassId) {
        const execution = executeAssessmentPackageImport({
          packageData,
          targetClassId,
          existingDefinitions: latestState.assessmentDefinitions || [],
          existingSessions: latestState.assessmentSessions || []
        });
        if (!execution.success) {
          const msg = execution.validation?.errors?.[0]?.message || "Paket asesmen tidak valid.";
          showToast(msg, 3500);
          return {
            success: false,
            error: new Error(msg)
          };
        }
        defsToAdd = execution.newDefinitions;
        sessionsToAdd = execution.newSessions;
        importedResults = execution.results;
        if (defsToAdd.length === 0 && sessionsToAdd.length === 0) {
          return {
            success: true,
            importedCount: 0,
            newDefinitions: [],
            newSessions: [],
            results: importedResults,
            error: null
          };
        }
      }

      const curDefs = latestState.assessmentDefinitions || [];
      const curSess = latestState.assessmentSessions || [];
      const saved = saveState(
        {
          ...latestState,
          assessmentDefinitions: [...curDefs, ...defsToAdd],
          assessmentSessions: [...curSess, ...sessionsToAdd]
        },
        Number.isFinite(Number(latestState?._storageRevision))
          ? { expectedRevision: latestState._storageRevision }
          : {}
      );
      if (saved && saved.success === false) {
        showToast("Gagal mengimpor paket asesmen ke penyimpanan lokal.", 3500);
        return {
          success: false,
          error: saved.error || new Error("Gagal menyimpan paket asesmen.")
        };
      }
      appState = saved;
      refreshState();
      return {
        success: true,
        importedCount: sessionsToAdd.length,
        newDefinitions: defsToAdd,
        newSessions: sessionsToAdd,
        results: importedResults,
        error: null
      };
    },
    createClassAssessment: (definition, session) => {
      const created = commands.createAssessmentDefinition(definition);
      if (!created?.id) return { success: false };
      const scheduled = commands.createAssessmentSession({
        ...session,
        definitionId: created.id,
        itemsSnapshot: created.items
      });
      return scheduled ? { success: true, data: scheduled } : { success: false };
    },
    saveAssessmentResult: (input, assessmentSetup, expected) => {
      if (assessmentSetup) {
        const existing = repositories.assessmentSessions.findBySession(assessmentSetup.sessionId)
          .find((session) => session.definitionId === assessmentSetup.definitionId);
        const assessment = existing ?? commands.createAssessmentSession(assessmentSetup);
        if (!assessment?.id) return { success: false, error: new Error("Sesi asesmen gagal disimpan.") };
        input = { ...input, assessmentSessionId: assessment.id };
      }
      // 1. Resolve parent teaching session and validate input consistency
      let parentSessionId = input.sessionId;

      if (input.assessmentSessionId) {
        const assessment = repositories.assessmentSessions.findById(input.assessmentSessionId);
        if (!assessment) {
          console.warn("Gagal: Assessment session tidak ditemukan.");
          showToast("Gagal menyimpan nilai: sesi asesmen tidak ditemukan.", 3000);
          return { success: false, error: new Error("Assessment session tidak ditemukan.") };
        }
        if (assessment.sessionId) {
          if (parentSessionId && parentSessionId !== assessment.sessionId) {
            console.warn("Konflik: sessionId input berbeda dengan sesi induk asesmen.");
            showToast("Gagal menyimpan nilai: konflik referensi sesi.", 3000);
            return { success: false, error: new Error("Konflik sessionId input dengan sesi induk asesmen.") };
          }
          parentSessionId = assessment.sessionId;
        }
      }

      // 2. Validate session status if linked to a teaching session
      if (parentSessionId) {
        const session = repositories.sessions.findById(parentSessionId);
        if (!session) {
          console.warn("Gagal: Sesi induk tidak ditemukan.");
          showToast("Gagal menyimpan nilai: sesi pembelajaran tidak ditemukan.", 3000);
          return { success: false, error: new Error("Sesi induk tidak ditemukan.") };
        }
        if (sessionManager.isReadOnly(session)) {
          showToast("Sesi sudah selesai/dibatalkan dan bersifat hanya baca.", 3000);
          return { success: false, error: new Error("Sesi hanya baca.") };
        }
      }

      // 3. Find existing result and validate consistency
      const allResults = repositories.assessmentResults.findAll();
      let existing = null;

      if (input.assessmentSessionId) {
        existing = allResults.find(
          (r) => r.studentId === input.studentId && r.assessmentSessionId === input.assessmentSessionId
        );
      } else if (input.definitionId && parentSessionId) {
        existing = allResults.find(
          (r) => r.studentId === input.studentId && r.sessionId === parentSessionId && r.definitionId === input.definitionId
        );
      } else if (parentSessionId) {
        existing = allResults.find(
          (r) => r.studentId === input.studentId && r.sessionId === parentSessionId
        );
      }

      if (existing) {
        const existingParentSessionId = existing.sessionId;
        const existingAssessment = existing.assessmentSessionId ? repositories.assessmentSessions.findById(existing.assessmentSessionId) : null;
        const existingAssessmentParentId = existingAssessment ? existingAssessment.sessionId : null;

        if (existingParentSessionId && existingAssessmentParentId && existingParentSessionId !== existingAssessmentParentId) {
          console.warn("Gagal: Inkonsistensi sesi induk pada hasil existing.");
          return { success: false, error: new Error("Inkonsistensi sesi induk pada hasil existing.") };
        }

        const finalParentId = existingParentSessionId || existingAssessmentParentId;

        if (finalParentId && parentSessionId && finalParentId !== parentSessionId) {
          console.warn("Gagal: Sesi induk input berbeda dari hasil existing.");
          return { success: false, error: new Error("Sesi induk input berbeda dari hasil existing.") };
        }

        if (finalParentId) {
          const session = repositories.sessions.findById(finalParentId);
          if (!session || sessionManager.isReadOnly(session)) {
            console.warn("Gagal: Sesi induk hasil existing tidak valid atau sudah diarsipkan.");
            return { success: false, error: new Error("Sesi induk tidak valid atau sudah diarsipkan.") };
          }
        }

        if (existing.assessmentSessionId && !existingAssessment) {
          console.warn("Gagal: Assessment session tidak ditemukan.");
          return { success: false, error: new Error("Assessment session tidak ditemukan.") };
        }
      }

      checkRecordEdit(existing, expected);

      // A rubric button computes a replacement array from the score shown on screen.
      // Compare its base after reading the current record inside the transaction.
      if (input.expectedItemResults && JSON.stringify(input.expectedItemResults) !== JSON.stringify(existing?.itemResults || [])) {
        const error = new Error("Nilai telah diubah. Muat ulang asesmen sebelum menyimpan kembali.");
        showToast(error.message);
        return { success: false, error };
      }

      // 4. Perform update/create with write verification
      let saveRes;
      if (existing) {
        const protectedUpdate = {
          ...input,
          id: existing.id,
          studentId: existing.studentId,
          sessionId: existing.sessionId,
          assessmentSessionId: existing.assessmentSessionId
        };
        saveRes = repositories.assessmentResults.update(existing.id, protectedUpdate);
      } else {
        saveRes = repositories.assessmentResults.create({
          ...input,
          sessionId: parentSessionId
        });
      }

      if (saveRes && saveRes.success === false) {
        const errMsg = saveRes.error?.name === "QuotaExceededError"
          ? "Penyimpanan penuh! Nilai tidak tersimpan."
          : "Gagal menyimpan nilai asesmen ke penyimpanan lokal.";
        showToast(errMsg, 3500);
        return {
          success: false,
          data: null,
          error: saveRes.error || new Error(errMsg)
        };
      }

      refreshState();
      const savedEntity = existing
        ? (Array.isArray(saveRes) ? saveRes.find((r) => r.id === existing.id) : null)
        : (Array.isArray(saveRes) ? saveRes.at(-1) : null);
      return { success: true, data: savedEntity, error: null };
    },

    // GROWTH RECORDS & MEASUREMENTS
    createGrowthRecord: (input) => {
      if (Array.isArray(input)) {
        const latestState = loadState();
        const createdRecords = input.map((item) => createGrowthRecord(item));
        const saveResult = saveState(
          {
            ...latestState,
            growthRecords: [...(latestState.growthRecords || []), ...createdRecords]
          },
          Number.isFinite(Number(latestState?._storageRevision))
            ? { expectedRevision: latestState._storageRevision }
            : {}
        );
        if (saveResult && saveResult.success === false) {
          showToast("Gagal menyimpan pemeriksaan pertumbuhan siswa.", 3500);
          return {
            success: false,
            data: [],
            error: saveResult.error || new Error("Gagal menyimpan pemeriksaan pertumbuhan.")
          };
        }
        refreshState();
        return { success: true, data: createdRecords, error: null };
      }

      const res = repositories.growthRecords.create(input);
      if (res && res.success === false) {
        showToast("Gagal menyimpan catatan pertumbuhan siswa.", 3500);
        return { success: false, data: null, error: res.error };
      }
      refreshState();
      return { success: true, data: Array.isArray(res) ? res.at(-1) : res, error: null };
    },
    deleteGrowthRecord: (id) => {
      const res = repositories.growthRecords.delete(id);
      if (res && res.success === false) {
        showToast("Gagal menghapus catatan pertumbuhan.", 3500);
        return { success: false, error: res.error };
      }
      refreshState();
      return { success: true, error: null };
    },

    // OBSERVATIONS
    createObservation: (input) => {
      const result = repositories.observations.create(input);
      if (result && result.success === false) {
        showToast("Gagal menyimpan observasi siswa.", 3500);
        return { success: false, data: null, error: result.error };
      }
      refreshState();
      return Object.assign(result, { success: true, error: null });
    },

    // STUDENT REPORTS PERSISTENCE
    saveStudentReport: (report) => {
      const savedResult = repositories.studentReports.upsertForStudent(report);
      if (!savedResult.success) {
        showToast("Gagal menyimpan draf laporan siswa ke penyimpanan lokal.", 3500);
        return savedResult;
      }
      refreshState();
      return savedResult;
    },

    // TEACHING SESSION LIFECYCLE
    createSession: (input) => {
      const activeSession = sessionManager.getActiveSession();
      if (activeSession && (activeSession.status === "active" || activeSession.status === "paused")) {
        const proceed = window.confirm("Terdapat sesi aktif yang akan dijeda. Lanjutkan?");
        if (!proceed) {
          return { success: false, cancelled: true };
        }
      }

      try {
        const created = sessionManager.createSession(input, { startImmediately: true });
        const newSession = Array.isArray(created) ? created.at(-1) : created;
        if (newSession && newSession.status === "active") {
          explicitSessionId = newSession.id;
          loadDefaultActivitiesForSession(newSession.id);
          refreshState();
          return { success: true, data: newSession, error: null };
        }
        return { success: false, error: new Error("Sesi gagal dibuat.") };
      } catch (err) {
        showToast(err?.message || "Gagal membuat sesi pembelajaran.", 3500);
        return { success: false, error: err };
      }
    },
    startSession: (id) => {
      try {
        sessionManager.startSession(id);
        refreshState();
        return { success: true, error: null };
      } catch (err) {
        showToast(err?.message || "Gagal memulai sesi.", 3500);
        return { success: false, error: err };
      }
    },
    pauseSession: (id) => {
      try {
        sessionManager.pauseSession(id);
        refreshState();
        return { success: true, error: null };
      } catch (err) {
        showToast(err?.message || "Gagal menjeda sesi.", 3500);
        return { success: false, error: err };
      }
    },
    resumeSession: (id) => {
      try {
        sessionManager.resumeSession(id);
        refreshState();
        return { success: true, error: null };
      } catch (err) {
        showToast(err?.message || "Gagal melanjutkan sesi.", 3500);
        return { success: false, error: err };
      }
    },
    updateSessionNotes: (id, notes, expected) => {
      const session = repositories.sessions.findById(id);
      checkRecordEdit(session, expected);
      if (session && sessionManager.isReadOnly(session)) {
        return { success: false, error: new Error("Sesi hanya baca.") };
      }
      const res = repositories.sessions.update(id, { notes });
      if (res && res.success === false) {
        showToast("Gagal menyimpan catatan sesi.", 3500);
        return { success: false, error: res.error };
      }
      refreshState();
      return { success: true, error: null };
    },
    finishSession: (id) => {
      const session = repositories.sessions.findById(id);
      if (!session || session.status !== "active") {
        throw new Error("Sesi tidak aktif. Muat ulang tampilan sesi lalu coba kembali.");
      }
      const completed = sessionManager.finishSession(id);
      explicitSessionId = id;
      refreshState();
      return completed;
    },
    cancelSession: (id) => {
      if (window.confirm("Batalkan sesi ini?")) {
        try {
          sessionManager.cancelSession(id);
          refreshState();
          return { success: true, error: null };
        } catch (err) {
          showToast(err?.message || "Gagal membatalkan sesi.", 3500);
          return { success: false, error: err };
        }
      }
      return { success: false, cancelled: true };
    },
    setSettingsActiveTab: (tabId) => {
      const allowed = ["school-teacher", "academic", "tags", "assessments", "ai", "backup"];
      settingsActiveTab = allowed.includes(tabId) ? tabId : "school-teacher";
      renderApp();
      if (usesIndexedDB && settingsActiveTab === "backup") void refreshIndexedReadModel();
    },
    requestAppRender: () => {
      renderApp();
    },
    openClassReports: (classId) => {
      if (classId) {
        uiState.classes.selectedClassId = classId;
        uiState.classes.mode = "detail";
        uiState.classes.activeTab = "reports";
      }
      setScreen(SCREENS.classes);
    }
  };
  return commands;
}

function loadDefaultActivitiesForSession(sessionId) {
  const latestState = loadState();
  const existing = (latestState.sessionActivities || []).filter((a) => a.sessionId === sessionId);
  if (existing.length > 0) return { success: true, error: null };

  const defaults = [
    {
      sessionId,
      name: "Pemanasan Dinamis & Peregangan",
      type: "pemanasan",
      durationMinutes: 10,
      notes: "Jogging keliling lapangan 2 putaran + peregangan kepala ke kaki",
      status: "pending"
    },
    {
      sessionId,
      name: "Materi & Demonstrasi Teknik",
      type: "materi",
      durationMinutes: 15,
      notes: "Penjelasan aba-aba, posisi tubuh, dan peragaan guru",
      status: "pending"
    },
    {
      sessionId,
      name: "Praktik & Drill Berpasangan / Kelompok",
      type: "latihan",
      durationMinutes: 20,
      notes: "Pengulangan gerakan mandiri dengan koreksi langsung",
      status: "pending"
    },
    {
      sessionId,
      name: "Aplikasi / Permainan Lapangan",
      type: "permainan",
      durationMinutes: 20,
      notes: "Game sederhana yang mempraktikkan keterampilan materi",
      status: "pending"
    },
    {
      sessionId,
      name: "Pendinginan, Evaluasi & Doa",
      type: "pendinginan",
      durationMinutes: 10,
      notes: "Pelepasan otot, evaluasi bersama, dan rekap kehadiran",
      status: "pending"
    }
  ].map((d) => createSessionActivity(d));

  const saved = saveState(
    {
      ...latestState,
      sessionActivities: [...(latestState.sessionActivities || []), ...defaults]
    },
    Number.isFinite(Number(latestState?._storageRevision))
      ? { expectedRevision: latestState._storageRevision }
      : {}
  );

  if (saved && saved.success === false) {
    return { success: false, error: saved.error };
  }
  return { success: true, error: null };
}

async function exportData(lease) {
  try {
    const filename = generateBackupFilename();
    if (usesIndexedDB) assertWorkspaceSession(lease);
    const backup = usesIndexedDB ? await exportWorkspaceBackup(lease.workspaceId) : null;
    if (usesIndexedDB) assertWorkspaceSession(lease);
    const persisted = backup?.state ?? loadState();
    const jsonContent = backup?.json ?? exportStateAsJson(persisted);
    const blob = new Blob([jsonContent], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
    if (lease?.identity) void recordWorkspaceExport(lease.workspaceId, filename, () => assertWorkspaceSession(lease)).catch(() => {});
    else recordManualExport({ filename, state: persisted });
    showToast(`✓ Cadangan diekspor: ${filename}`, 2500);
    return { success: true, filename, content: jsonContent };
  } catch (error) {
    if (usesIndexedDB && !isWorkspaceSession(lease)) return { success: false, cancelled: true };
    console.warn("Gagal mengekspor data cadangan:", error);
    const errMsg = formatSafeStartupError(error);
    showToast(`Ekspor cadangan gagal: ${errMsg}`, 4000);
    void showInfoModal({
      title: "Ekspor Cadangan Gagal",
      message: `Cadangan tidak dibuat karena data lokal tidak dapat dibaca secara aman (${errMsg}).`,
      buttonText: "Tutup",
      tone: "error"
    });
    return { success: false, error };
  }
}

let isImportingBackup = false;

function formatSafeRestoreError(error) {
  if (!error) {
    return "Data cadangan tidak berhasil disimpan ke perangkat.";
  }
  if (error.name === "QuotaExceededError" || error.code === 22) {
    return "Penyimpanan lokal perangkat penuh sehingga data cadangan gagal disimpan.";
  }
  const rawMessage = typeof error === "string" ? error : (error.message || "");
  const cleanMessage = rawMessage.trim();
  if (!cleanMessage) {
    return "Data cadangan tidak dapat diproses atau gagal disimpan ke perangkat.";
  }
  return cleanMessage.length > 320 ? `${cleanMessage.slice(0, 317)}...` : cleanMessage;
}

async function importData(fileOrText, lease) {
  if (usesIndexedDB && !isWorkspaceSession(lease)) return { success: false, cancelled: true };
  if (lease?.importingBackup || (!lease && isImportingBackup)) {
    return { success: false, cancelled: true };
  }
  if (lease) lease.importingBackup = true;
  else isImportingBackup = true;

  const getTextPromise = typeof fileOrText === "string"
    ? Promise.resolve(fileOrText)
    : (fileOrText && typeof fileOrText.text === "function" ? fileOrText.text() : Promise.reject(new Error("File atau data tidak valid")));

  try {
    const text = await getTextPromise;
    if (lease) assertWorkspaceSession(lease);
    const check = inspectBackupJson(text);
    if (!check.valid) {
      showToast(`Impor gagal: ${check.error}`, 3500);
      await showInfoModal({
        title: "Data Cadangan Tidak Valid",
        message: check.error,
        buttonText: "Tutup",
        tone: "error"
      });
      return { success: false, error: new Error(check.error) };
    }

    const s = check.summary;
    const summaryLines = [
      "Ringkasan isi file cadangan:",
      `• Kelas: ${s.classes}`,
      `• Siswa: ${s.students}`,
      `• Perencanaan Asesmen: ${s.assessmentDefinitions}`,
      `• Sesi Asesmen: ${s.assessmentSessions}`,
      `• Hasil Penilaian: ${s.assessmentResults}`,
      `• Catatan Pertumbuhan: ${s.growthRecords}`,
      `• Laporan Siswa: ${s.studentReports}`,
      ""
    ];

    if (check.warnings && check.warnings.length > 0) {
      summaryLines.push(
        `Peringatan referensi data (${check.warnings.length}):`,
        ...check.warnings.map((warning) => `• ${warning}`),
        ""
      );
    }

    summaryLines.push(
      "⚠️ PERINGATAN PENTING:",
      "Memulihkan cadangan ini akan MENGGANTI SELURUH DATA yang tersimpan di perangkat lokal saat ini.",
      "Data lokal aktif akan ditimpa dengan isi cadangan ini.",
      "",
      "Apakah Anda yakin ingin melanjutkan proses pemulihan data?"
    );

    const confirmMessage = summaryLines.join("\n");
    const restoreRevision = usesIndexedDB ? (await readAuthoritativeState(lease))._storageRevision : null;
    const userConfirmed = await showConfirmModal({
      title: "Pulihkan Data Cadangan",
      message: confirmMessage,
      confirmText: "Pulihkan Data",
      cancelText: "Batalkan",
      pendingText: "Memulihkan...",
      danger: true
    });

    if (lease) assertWorkspaceSession(lease);
    if (!userConfirmed) {
      showToast("Pemulihan data dibatalkan oleh pengguna.", 2500);
      return { success: false, cancelled: true };
    }

    const result = usesIndexedDB
      ? await restoreWorkspace(text, restoreRevision, lease)
      : importStateFromJson(text);
    if (!result || !result.success) {
      const errMsg = formatSafeRestoreError(result?.error);
      const rollbackNote = result?.rollbackConflict
        ? "Perubahan terbaru dari tab lain dipertahankan agar tidak tertimpa."
        : result?.rollbackVerified === false
          ? "Peringatan: verifikasi pemulihan rollback otomatis gagal. Periksa atau unduh salinan cadangan sebelum mencoba lagi."
          : "Data sebelumnya tetap dipertahankan secara utuh.";
      showToast("Pemulihan data gagal. Periksa pesan diagnostik.", 3500);
      await showInfoModal({
        title: "Pemulihan Data Gagal",
        message: `${errMsg}\n\n${rollbackNote}`,
        buttonText: "Tutup",
        tone: "error"
      });
      return { success: false, error: result?.error || new Error(errMsg) };
    }

    if (usesIndexedDB) renderApp();
    else {
      appState = result.state || loadState();
      refreshState();
    }
    showToast("✓ Data cadangan berhasil dipulihkan.", 3000);
    await showInfoModal({
      title: "Pemulihan Data Berhasil",
      message: "Seluruh data cadangan berhasil dipulihkan ke penyimpanan lokal perangkat ini.",
      buttonText: "Tutup",
      tone: "success"
    });
    if (lease) assertWorkspaceSession(lease);
    return { success: true, state: appState };
  } catch (error) {
    if (lease && !isWorkspaceSession(lease)) return { success: false, cancelled: true };
    const errMsg = formatSafeRestoreError(error);
    showToast("Pemulihan data gagal.", 3500);
    await showInfoModal({
      title: "Pemulihan Data Gagal",
      message: `${errMsg}\n\nData sebelumnya tetap dipertahankan secara utuh.`,
      buttonText: "Tutup",
      tone: "error"
    });
    console.warn("Import data gagal.", error);
    return { success: false, error };
  } finally {
    if (lease) lease.importingBackup = false;
    else isImportingBackup = false;
  }
}

function acceptWorkspaceState(state, pendingCount) {
  if (!appState || state._storageRevision >= appState._storageRevision) {
    appState = state;
    setIndexedReadModel(state);
    pendingChanges = pendingCount;
    cloudSyncStatus = { ...cloudSyncStatus, pendingCount };
    if (workspaceSession?.identity && accountState) {
      accountState = {
        ...accountState,
        sync: cloudSyncStatus,
        syncSummary: Object.fromEntries(Object.values(COLLECTIONS).map((name) => [name, state[name].length]))
      };
    }
  }
}

function isWorkspaceSession(lease) {
  return Boolean(lease && lease === workspaceSession && !lease.controller.signal.aborted &&
    (!lease.identity || accountAuth?.allows(lease.identity)));
}

function assertWorkspaceSession(lease) {
  if (!isWorkspaceSession(lease)) throw new Error("Sesi workspace telah berubah.");
}

async function readAuthoritativeState(lease) {
  assertWorkspaceSession(lease);
  const state = await getWorkspaceState(lease.workspaceId);
  assertWorkspaceSession(lease);
  if (!state) throw new Error("Workspace IndexedDB tidak ditemukan.");
  return state;
}

async function restoreWorkspace(text, expectedRevision, lease) {
  assertWorkspaceSession(lease);
  const result = await restoreWorkspaceBackup(text, {
    expectedRevision,
    workspaceId: lease.workspaceId,
    signal: lease.controller.signal,
    assertActive: () => assertWorkspaceSession(lease)
  });
  assertWorkspaceSession(lease);
  acceptWorkspaceState(result.state, result.pendingCount);
  cloudSync?.schedule();
  return { success: true, state: result.state };
}

function showToast(message, duration) {
  if (commandEffects) commandEffects.toasts.push([message, duration]);
  else showImmediateToast(message, duration);
}

async function copySyncDiagnostics() {
  const diagnostics = {
    status: cloudSyncStatus.status,
    pendingCount: pendingChanges,
    lastSyncedAt: cloudSyncStatus.lastSyncedAt ?? null,
    online: navigator.onLine !== false,
    errorCode: cloudSyncStatus.lastErrorCode ?? null,
    conflictCount: cloudSyncStatus.conflictCount ?? 0
  };
  try {
    await navigator.clipboard.writeText(JSON.stringify(diagnostics, null, 2));
    showToast("Diagnostik sinkronisasi aman disalin.", 2500);
    return { success: true };
  } catch {
    showToast("Diagnostik tidak dapat disalin pada perangkat ini.", 3000);
    return { success: false };
  }
}

async function runWorkspaceCommand(name, command, args, lease) {
  if (!isWorkspaceSession(lease)) return { success: false, cancelled: true };
  const effects = { render: false, toasts: [] };
  try {
    const result = await mutateWorkspace((current) => {
      assertWorkspaceSession(lease);
      const previous = { appState, activeModalStudentId, explicitSessionId };
      commandEffects = effects;
      appState = current;
      try {
        const draft = stageWorkspaceCommand(current, () => command(...args));
        if (draft.value?.success !== false) {
          effects.selection = { activeModalStudentId, explicitSessionId };
        }
        return draft;
      } finally {
        ({ appState, activeModalStudentId, explicitSessionId } = previous);
        commandEffects = null;
      }
    }, { workspaceId: lease.workspaceId, signal: lease.controller.signal });
    assertWorkspaceSession(lease);
    acceptWorkspaceState(result.state, result.pendingCount);
    if (result.committed) cloudSync?.schedule();
    if (effects.selection) ({ activeModalStudentId, explicitSessionId } = effects.selection);
    if (effects.render) renderApp();
    for (const [message, duration] of effects.toasts) showToast(message, duration);
    return result.value;
  } catch (error) {
    if (!isWorkspaceSession(lease)) return { success: false, cancelled: true };
    showToast("Penyimpanan gagal. " + formatSafeStartupError(error), 4000);
    if (name === "finishSession") throw error;
    if (name === "createAssessmentSession" || name === "createAssessmentDefinition") return null;
    return { success: false, error };
  }
}

const viewActions = new Set([
  "openStudentDetail", "closeStudentDetail", "setSettingsActiveTab", "requestAppRender"
]);

function createAppActions(sessionContext = {}, lease = workspaceSession) {
  const commands = { navigate: setScreen, ...createCrudActions() };
  if (!usesIndexedDB) delete commands.createClassAssessment;
  if (usesIndexedDB) {
    for (const [name, command] of Object.entries(commands)) {
      commands[name] = (...args) => {
        if (!isWorkspaceSession(lease)) return { success: false, cancelled: true };
        return commandEffects || viewActions.has(name) ? command(...args) : runWorkspaceCommand(name, command, args, lease);
      };
    }
  }
  return {
    ...sessionContext, ...commands,
    exportData: () => exportData(lease),
    importData: (content) => importData(content, lease),
    logout: lease?.identity ? () => isWorkspaceSession(lease) && accountAuth.signOut() : undefined,
    syncNow: lease?.identity ? () => cloudSync?.sync() : undefined,
    consentInitialUpload: lease?.identity ? () => cloudSync?.consentInitialUpload() : undefined,
    resolveSyncConflict: lease?.identity ? (conflictId, choice) => cloudSync?.resolveConflict(conflictId, choice) : undefined,
    resolveInitialSyncUsingCloud: lease?.identity
      ? (conflictId) => cloudSync?.resolveInitialConflictUsingCloud(conflictId)
      : undefined,
    copySyncDiagnostics: lease?.identity ? () => copySyncDiagnostics() : undefined,
    workspaceId: lease?.workspaceId ?? null,
    workspaceSignal: lease?.controller.signal,
    atomicAssessmentSetup: usesIndexedDB
  };
}

Object.assign(actions, createAppActions({}, localWorkspaceSession));

function formatSafeStartupError(error) {
  if (!error) {
    return "Terjadi gangguan teknis yang tidak terduga.";
  }
  const raw = typeof error === "string" ? error : (error.message || String(error));
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) {
    return "Terjadi gangguan teknis yang tidak terduga.";
  }
  return clean.length > 240 ? `${clean.slice(0, 237)}...` : clean;
}

function setBootDiagnosticState(stage, ok, message = "") {
  if (typeof window !== "undefined") {
    window.__pjokBootState = { stage, ok: Boolean(ok), message };
  }
}

function hasExistingValidUi(root) {
  if (!root || !Array.isArray(root.children) && typeof root.childElementCount !== "number" && !root.children?.length) {
    return false;
  }
  const children = root.children ? Array.from(root.children) : [];
  if (children.length === 0) {
    return Boolean(root.childElementCount && root.childElementCount > 0);
  }
  return children.some((el) => {
    const cls = typeof el?.className === "string" ? el.className : "";
    return !cls.includes("startup-diagnostic-screen");
  });
}

function renderStartupDiagnostic(root, issue, { onOpenDashboard } = {}) {
  if (!root || typeof document === "undefined" || typeof document.createElement !== "function") {
    return null;
  }

  const stage = issue?.stage || "render";
  const isStorageFailure = stage === "storage-init";
  const headingText = isStorageFailure
    ? "Gagal Memuat Data Lokal"
    : "Gagal Menampilkan Antarmuka";
  const detailCopy = isStorageFailure
    ? "Aplikasi mendeteksi gangguan saat membaca data penyimpanan lokal. Data yang tersimpan tidak dihapus atau direset otomatis agar tetap aman."
    : "Terjadi kesalahan saat menyusun tampilan layar. Data lokal Anda tetap aman dan tidak diubah.";
  const safeReason = formatSafeStartupError(issue?.error);

  const screen = document.createElement("main");
  screen.className = "screen wide-screen startup-diagnostic-screen";
  if (screen.style) {
    screen.style.padding = "24px 16px";
    screen.style.maxWidth = "640px";
    screen.style.margin = "24px auto";
  }

  const card = document.createElement("section");
  card.className = "settings-card startup-diagnostic-card";
  if (card.style) {
    card.style.padding = "20px";
    card.style.borderRadius = "14px";
    card.style.border = "1px solid #fca5a5";
    card.style.background = "#fff";
  }

  const badge = document.createElement("p");
  badge.className = "eyebrow";
  badge.textContent = `Diagnostik Startup (${stage})`;

  const heading = document.createElement("h1");
  heading.className = "screen-title";
  heading.textContent = headingText;

  const copy = document.createElement("p");
  copy.className = "screen-copy";
  copy.textContent = detailCopy;

  const detailBox = document.createElement("p");
  detailBox.className = "startup-diagnostic-detail";
  detailBox.textContent = `Detail: ${safeReason}`;
  if (detailBox.style) {
    detailBox.style.padding = "10px 12px";
    detailBox.style.borderRadius = "8px";
    detailBox.style.background = "#fef2f2";
    detailBox.style.color = "#991b1b";
    detailBox.style.fontSize = "0.9rem";
    detailBox.style.wordBreak = "break-word";
  }

  const actionRow = document.createElement("div");
  actionRow.className = "startup-diagnostic-actions";
  if (actionRow.style) {
    actionRow.style.display = "flex";
    actionRow.style.flexWrap = "wrap";
    actionRow.style.gap = "10px";
    actionRow.style.marginTop = "16px";
  }

  const reloadBtn = document.createElement("button");
  reloadBtn.type = "button";
  reloadBtn.className = "primary-action compact-action";
  reloadBtn.textContent = "Muat Ulang Halaman";
  if (typeof reloadBtn.addEventListener === "function") {
    reloadBtn.addEventListener("click", () => {
      if (typeof window !== "undefined" && window.location && typeof window.location.reload === "function") {
        window.location.reload();
      }
    });
  }
  actionRow.append(reloadBtn);

  if (stage === "render" && typeof onOpenDashboard === "function") {
    const homeBtn = document.createElement("button");
    homeBtn.type = "button";
    homeBtn.className = "btn-tool compact-action";
    homeBtn.textContent = "Buka Beranda";
    if (typeof homeBtn.addEventListener === "function") {
      homeBtn.addEventListener("click", onOpenDashboard);
    }
    actionRow.append(homeBtn);
  }

  if (isStorageFailure && typeof issue?.rawState === "string" && issue.rawState.length > 0 && typeof Blob !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    const rescueBtn = document.createElement("button");
    rescueBtn.type = "button";
    rescueBtn.className = "btn-tool compact-action";
    rescueBtn.textContent = "Unduh Salinan Data Mentah";
    if (typeof rescueBtn.addEventListener === "function") {
      rescueBtn.addEventListener("click", () => {
        try {
          const blob = new Blob([issue.rawState], { type: "application/json" });
          const url = URL.createObjectURL(blob);
          const link = document.createElement("a");
          link.href = url;
          link.download = `GuruPJOK_RawBackup_${new Date().toISOString().slice(0, 10)}.json`;
          if (typeof link.click === "function") link.click();
          URL.revokeObjectURL(url);
        } catch (dlErr) {
          console.warn("Gagal mengunduh salinan data mentah:", dlErr);
        }
      });
    }
    actionRow.append(rescueBtn);
  }

  card.append(badge, heading, copy, detailBox, actionRow);
  screen.append(card);
  root.replaceChildren(screen);
  return screen;
}

export function renderApp(options = {}) {
  if (commandEffects) {
    commandEffects.render = true;
    return;
  }
  if (storageStarting) {
    closeWorkspaceAssessmentImport();
    if (appRoot) {
      const status = document.createElement("p");
      status.setAttribute("role", "status");
      status.textContent = storageStatus;
      appRoot.replaceChildren(status);
    }
    return { ok: false, stage: "storage-starting" };
  }
  if (startupIssue) {
    closeWorkspaceAssessmentImport();
    setBootDiagnosticState(startupIssue.stage, false, formatSafeStartupError(startupIssue.error));
    if (appRoot) {
      renderStartupDiagnostic(appRoot, startupIssue);
    }
    return { ok: false, stage: startupIssue.stage, preserved: false, error: startupIssue.error };
  }

  if (usesIndexedDB && !isWorkspaceSession(workspaceSession)) {
    closeWorkspaceAssessmentImport();
    const target = options.root ?? appRoot;
    if (target) target.replaceChildren(renderAccountScreen(accountState ?? { status: "initializing" }, accountActions));
    setBootDiagnosticState("auth", true);
    return { ok: true, stage: "auth" };
  }

  const activeImport = getActiveAssessmentImportContext();
  if (activeImport) {
    const currentWorkspaceId = workspaceSession?.workspaceId ?? null;
    const currentScreen = appState?.currentScreen;
    const isClassesScreen = currentScreen === SCREENS.classes || currentScreen === SCREENS.masterData;
    const selectedClassId = uiState?.classes?.selectedClassId ?? null;
    const classMode = uiState?.classes?.mode ?? "list";
    const classStillExists = (appState?.classes || []).some((c) => c.id === activeImport.classId);

    if (
      activeImport.workspaceId !== currentWorkspaceId ||
      !isClassesScreen ||
      classMode !== "detail" ||
      selectedClassId !== activeImport.classId ||
      !classStillExists
    ) {
      closeWorkspaceAssessmentImport();
    } else {
      syncAssessmentImportContext();
    }
  }

  const sessionContext = getSessionContext();

  const appActions = createAppActions(sessionContext);

  actions = appActions;
  if (typeof window !== "undefined") {
    window.actions = appActions;
  }
  if (typeof globalThis !== "undefined") {
    globalThis.actions = appActions;
  }

  const targetRoot = options.root !== undefined ? options.root : appRoot;
  if (!targetRoot) {
    return { ok: true, stage: "headless", skippedDom: true };
  }

  const screenRenderer = typeof options.renderScreenFn === "function" ? options.renderScreenFn : renderScreen;
  const navRenderer = typeof options.createNavigationFn === "function" ? options.createNavigationFn : createNavigation;

  let nextNodes;
  try {
    const header = document.createElement("header");
    header.className = "app-header";

    const title = document.createElement("span");
    title.className = "app-name";
    title.textContent = "PJOK Assistant";

    const status = document.createElement("span");
    status.className = "offline-status";
    status.textContent = (typeof navigator !== "undefined" && navigator.onLine) ? "Siap" : "Offline";

    header.append(title, status);

    const sessionNotice = sessionContext.resumeAvailable && appState.currentScreen !== SCREENS.session
      ? createResumeBanner(sessionContext.session)
      : null;

    const globalAiBanner = createGlobalAiBanner(uiState?.classes?.batchState, appActions);

    const screenNode = screenRenderer(
      {
        ...appState,
        session: sessionContext.session,
        sessionContext,
        settingsActiveTab,
        pendingStorageChanges: usesIndexedDB ? pendingChanges : undefined,
        account: accountState,
        uiState
      },
      appActions
    );

    const navNode = navRenderer(appState.currentScreen, appActions.navigate);

    if (!screenNode || !navNode) {
      throw new Error("Komponen layar atau navigasi mengembalikan elemen kosong.");
    }

    nextNodes = [header];
    if (sessionNotice) {
      nextNodes.push(sessionNotice);
    }
    if (globalAiBanner) {
      nextNodes.push(globalAiBanner);
    }
    nextNodes.push(screenNode, navNode);
  } catch (renderError) {
    console.error("[RENDER ERROR] Gagal merender tampilan utama:", renderError);
    setBootDiagnosticState("render", false, formatSafeStartupError(renderError));

    if (hasExistingValidUi(targetRoot)) {
      try {
        showToast("Gagal memperbarui tampilan. Tampilan terakhir dipertahankan.", 3500);
      } catch (_) {}
      return { ok: false, stage: "render", preserved: true, error: renderError };
    }

    renderStartupDiagnostic(targetRoot, { stage: "render", error: renderError }, {
      onOpenDashboard: () => {
        appState = {
          ...appState,
          currentScreen: SCREENS.dashboard
        };
        renderApp({ root: targetRoot });
      }
    });
    return { ok: false, stage: "render", preserved: false, error: renderError };
  }

  targetRoot.replaceChildren(...nextNodes);
  setBootDiagnosticState("ready", true);

  // Render modal on top if active
  if (activeModalStudentId) {
    try {
      targetRoot.append(
        renderStudentDetailModal(
          activeModalStudentId,
          {
            ...appState,
            growthRecords: repositories.growthRecords.findAll(),
            attendanceRecords: repositories.attendanceRecords.findAll(),
            assessmentResults: repositories.assessmentResults.findAll(),
            assessmentDefinitions: repositories.assessmentDefinitions.findAll(),
            assessmentSessions: repositories.assessmentSessions.findAll(),
            observations: repositories.observations.findAll(),
            sessions: repositories.sessions.findAll(),
            classes: repositories.classes.findAll(),
            students: repositories.students.findAll(),
            tags: repositories.tags.findAll(),
            studentNotes: repositories.notes.findAll(),
            actions: appActions
          },
          () => {
            activeModalStudentId = null;
            renderApp();
          }
        )
      );
    } catch (modalErr) {
      console.error("[RUNTIME ERROR] Failed to render student detail modal:", modalErr);
    }
  }

  return { ok: true, stage: "ready" };
}

function createResumeBanner(session) {
  const banner = document.createElement("section");
  banner.className = "resume-banner";

  const text = document.createElement("div");
  const title = document.createElement("strong");
  title.textContent = "Lanjutkan sesi mengajar aktif?";
  const subtitle = document.createElement("span");
  subtitle.textContent = session ? `Sesi ${session.sessionNumber || ""} (${session.topic || "PJOK"}) masih ${session.status}.` : "";
  text.append(title, subtitle);

  const button = document.createElement("button");
  button.type = "button";
  button.className = "text-button";
  button.textContent = "Lanjutkan Sesi";
  button.addEventListener("click", () => actions.navigate(SCREENS.session));

  banner.append(text, button);
  return banner;
}

function createGlobalAiBanner(batchState, actions) {
  if (!batchState) return null;
  if (!batchState.isBatchGenerating && !batchState.statusSummary) return null;

  const banner = document.createElement("section");
  banner.className = "global-ai-banner";

  const isRunning = Boolean(batchState.isBatchGenerating);
  const isPausedOrHalted = Boolean(
    !isRunning &&
    batchState.statusSummary &&
    /(dijeda|dihentikan|dibatalkan)/i.test(batchState.statusSummary)
  );

  // Top Row (Title / Status & Action Button)
  const topRow = document.createElement("div");
  topRow.className = "global-ai-banner-header";

  const titleGroup = document.createElement("div");
  titleGroup.className = "global-ai-banner-title";

  const classSpan = document.createElement("span");
  classSpan.className = "font-normal opacity-80";
  classSpan.textContent = `• ${batchState.className || "Kelas"}`;

  if (isRunning) {
    titleGroup.append(document.createTextNode("✨ AI sedang membuat laporan "), classSpan);
  } else if (isPausedOrHalted) {
    titleGroup.append(document.createTextNode("⚠️ Laporan AI dijeda "), classSpan);
  } else {
    titleGroup.append(document.createTextNode("✓ Laporan AI selesai "), classSpan);
  }

  const actionsGroup = document.createElement("div");
  actionsGroup.className = "global-ai-banner-actions";

  const actionBtn = document.createElement("button");
  actionBtn.type = "button";
  actionBtn.className = "global-ai-banner-btn";
  actionBtn.textContent = isRunning ? "Buka Proses" : "Lihat Hasil";
  actionBtn.addEventListener("click", () => {
    if (actions?.openClassReports && batchState.classId) {
      actions.openClassReports(batchState.classId);
    }
  });
  actionsGroup.append(actionBtn);

  if (!isRunning) {
    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "global-ai-banner-dismiss";
    dismissBtn.textContent = "✕";
    dismissBtn.title = "Tutup Notifikasi";
    dismissBtn.addEventListener("click", () => {
      batchState.statusSummary = null;
      if (actions?.requestAppRender) {
        actions.requestAppRender();
      }
    });
    actionsGroup.append(dismissBtn);
  }

  topRow.append(titleGroup, actionsGroup);
  banner.append(topRow);

  // Middle/Bottom Meta Line
  const completedCount = (batchState.successCount || 0) + (batchState.failedCount || 0) + (batchState.skippedCount || 0);
  const totalStudents = batchState.totalStudents || 0;

  const metaRow = document.createElement("div");
  metaRow.className = "global-ai-banner-meta";

  if (isRunning) {
    const diag = batchState.diagnostic;
    const activeStudentSpan = document.createElement("span");
    if (diag?.stage === BATCH_STAGES.QUEUE_PACING_WAITING) {
      const targetEndMs = diag.pacingStartedAt
        ? new Date(diag.pacingStartedAt).getTime() + (diag.pacingWaitMs || 0)
        : Date.now() + (diag.pacingWaitMs || 0);
      const remainingSec = Math.max(0, Math.ceil((targetEndMs - Date.now()) / 1000));
      activeStudentSpan.textContent = `Siswa ${batchState.currentStudentIndex || 0} dari ${totalStudents} (${batchState.currentStudentName || "-"}) • Menunggu antrean AI dalam ${remainingSec} detik.`;
    } else if (diag?.stage === BATCH_STAGES.QUEUE_WAITING) {
      activeStudentSpan.textContent = `Siswa ${batchState.currentStudentIndex || 0} dari ${totalStudents} (${batchState.currentStudentName || "-"}) • Menunggu giliran antrean AI...`;
    } else if (diag?.stage === BATCH_STAGES.API_RETRY_WAITING) {
      const retryAttempt = diag.retryAttempt || 1;
      const maxRetries = diag.maxRetries || 3;
      const reasonText = diag.retryReasonText || "Layanan AI sedang tidak tersedia.";
      activeStudentSpan.textContent = `Siswa ${batchState.currentStudentIndex || 0} dari ${totalStudents} (${batchState.currentStudentName || "-"}) • ${reasonText} Percobaan ulang ${retryAttempt} dari ${maxRetries}`;
    } else {
      const stageLabel = getDiagnosticStageLabel(diag?.stage);
      activeStudentSpan.textContent = `Siswa ${batchState.currentStudentIndex || 0} dari ${totalStudents}: ${batchState.currentStudentName || "-"} (${stageLabel}) • ${completedCount} / ${totalStudents} selesai`;
    }
    metaRow.append(activeStudentSpan);
  } else {
    const statsSpan = document.createElement("span");
    const unprocessed = batchState.unprocessedCount || 0;
    statsSpan.textContent = unprocessed > 0
      ? `${batchState.successCount || 0} berhasil • ${batchState.failedCount || 0} gagal • ${batchState.skippedCount || 0} dilewati • ${unprocessed} belum diproses`
      : `${batchState.successCount || 0} berhasil • ${batchState.failedCount || 0} gagal • ${batchState.skippedCount || 0} dilewati`;
    metaRow.append(statsSpan);
  }

  banner.append(metaRow);

  // Progress bar if running
  if (isRunning && totalStudents > 0) {
    const progressBg = document.createElement("div");
    progressBg.className = "global-ai-banner-progress-bg";
    const progressFill = document.createElement("div");
    progressFill.className = "global-ai-banner-progress-fill";
    const pct = Math.min(100, Math.round((completedCount / totalStudents) * 100));
    progressFill.style.width = `${pct}%`;
    progressBg.append(progressFill);
    banner.append(progressBg);
  }

  return banner;
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) {
    return;
  }

  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./service-worker.js").catch((error) => {
      console.warn("Service worker gagal didaftarkan.", error);
    });
  });
}

function clearWorkspaceSession() {
  cloudSync?.dispose();
  cloudSync = null;
  cloudSyncStatus = { status: "pending", pendingCount: 0, lastSyncedAt: null };
  workspaceSession?.controller.abort();
  accountCandidate?.controller.abort();
  workspaceSession = null;
  accountCandidate = null;
  appState = null;
  setIndexedReadModel(null);
  pendingChanges = 0;
  activeModalStudentId = null;
  explicitSessionId = null;
  settingsActiveTab = "school-teacher";
  uiState = createUiState();
  clearClassWorkspaceUi();
  closeWorkspaceCamera();
  closeWorkspaceAssessmentImport();
  clearWorkspaceFeedback();
  for (const backdrop of document.body?.querySelectorAll?.(".modal-backdrop") ?? []) backdrop.remove();
  actions = {};
  window.actions = actions;
  globalThis.actions = actions;
}

async function openAccountWorkspace(candidate, { checkOffer = true } = {}) {
  const { identity, workspaceId } = candidate;
  const assertActive = () => {
    if (accountCandidate !== candidate || !accountAuth.allows(identity)) throw new Error("Sesi workspace telah berubah.");
  };
  try {
    assertActive();
    await initializeWorkspace(workspaceId);
    assertActive();
    const offer = checkOffer ? await getLegacyClaimOffer(workspaceId) : null;
    assertActive();
    if (offer) {
      candidate.offer = offer;
      accountState = { ...identity, status: "claim", offer };
      renderApp();
      return;
    }
    const { state, pendingCount } = await getWorkspaceView(workspaceId);
    assertActive();
    const syncMetadata = await getWorkspaceSyncMetadata(workspaceId);
    assertActive();
    if (syncMetadata) {
      cloudSyncStatus = {
        status: syncMetadata.status ?? "pending",
        pendingCount,
        lastSyncedAt: syncMetadata.lastSyncedAt ?? null,
        conflictCount: syncMetadata.conflicts?.length ?? 0,
        conflicts: syncMetadata.conflicts ?? [],
        lastErrorCode: syncMetadata.lastErrorCode ?? null,
        retryable: syncMetadata.retryable ?? false
      };
    } else {
      cloudSyncStatus = { status: "pending", pendingCount, lastSyncedAt: null };
    }
    workspaceSession = { workspaceId, identity, controller: candidate.controller };
    cloudSync = createCloudSync({
      client: supabaseClient,
      workspaceId,
      signal: candidate.controller.signal,
      initialStatus: cloudSyncStatus,
      isActive: () => isWorkspaceSession(workspaceSession) && workspaceSession.workspaceId === workspaceId,
      onRemoteState(state, pendingCount) {
        if (!isWorkspaceSession(workspaceSession) || workspaceSession.workspaceId !== workspaceId) return;
        acceptWorkspaceState(state, pendingCount);
        renderApp();
      },
      onStatus(status) {
        if (!isWorkspaceSession(workspaceSession) || workspaceSession.workspaceId !== workspaceId) return;
        cloudSyncStatus = status;
        accountState = { ...workspaceSession.identity, sync: status, syncSummary: accountState?.syncSummary };
        renderApp();
        if (status.status === "initial-consent-required") {
          void getWorkspaceState(workspaceId).then((localState) => {
            if (!isWorkspaceSession(workspaceSession) || workspaceSession.workspaceId !== workspaceId || !localState) return;
            accountState = {
              ...workspaceSession.identity,
              sync: cloudSyncStatus,
              syncSummary: Object.fromEntries(Object.values(COLLECTIONS).map((name) => [name, localState[name].length]))
            };
            renderApp();
          });
        }
      }
    });
    accountState = { ...identity, sync: cloudSyncStatus };
    acceptWorkspaceState(state, pendingCount);
    renderApp();
    void cloudSync.sync();
  } catch (error) {
    if (accountCandidate !== candidate || !accountAuth.allows(identity)) return;
    accountState = { ...identity, status: "workspace-error", message: formatSafeStartupError(error) };
    renderApp();
  }
}

function handleAccountChange(identity) {
  if (identity.grantId && accountCandidate?.identity.grantId === identity.grantId) {
    accountCandidate.identity = identity;
    if (workspaceSession) {
      const changed = accountState?.status !== identity.status || accountState?.email !== identity.email;
      workspaceSession.identity = identity;
      accountState = { ...identity, sync: cloudSyncStatus };
      if (changed) renderApp();
      if (identity.status === "authenticated-online") cloudSync?.schedule(0);
    }
    return;
  }
  clearWorkspaceSession();
  accountState = identity;
  if (identity.grantId) {
    accountCandidate = { identity, workspaceId: accountWorkspaceId(identity.userId), controller: new AbortController() };
    accountState = { ...identity, status: "account-switching" };
    renderApp();
    void openAccountWorkspace(accountCandidate);
  } else {
    renderApp();
  }
}

function recoveryRedirect() {
  const redirect = new URL("./", window.location.href);
  if (redirect.protocol !== "https:" && redirect.hostname !== "localhost") {
    throw new Error("Buka GuruPJOK melalui situs web untuk memulihkan kata sandi.");
  }
  redirect.searchParams.set("recovery", "1");
  return redirect.href;
}

const accountActions = {
  login: (email, password) => accountAuth.signIn(email, password),
  logout: () => accountAuth.signOut(),
  sendPasswordReset: (email) => accountAuth.sendPasswordReset(email, recoveryRedirect()),
  updatePassword: (password) => accountAuth.updatePassword(password),
  retryWorkspace: () => accountCandidate && openAccountWorkspace(accountCandidate),
  async decideClaim(claim) {
    const candidate = accountCandidate;
    if (!candidate?.offer || accountState.status !== "claim") return;
    const assertActive = () => {
      if (accountCandidate !== candidate || !accountAuth.allows(candidate.identity)) throw new Error("Sesi workspace telah berubah.");
    };
    accountState = { ...candidate.identity, status: "account-switching" };
    renderApp();
    try {
      await decideLegacyClaim(candidate.workspaceId, {
        claim,
        expectedRevision: candidate.offer.revision,
        assertActive,
        signal: candidate.controller.signal
      });
      assertActive();
      await openAccountWorkspace(candidate, { checkOffer: false });
    } catch (error) {
      if (accountCandidate !== candidate || !accountAuth.allows(candidate.identity)) return;
      accountState = { ...candidate.identity, status: "workspace-error", message: formatSafeStartupError(error) };
      renderApp();
    }
  }
};

async function startIndexedStorage() {
  let rawState = null;
  try {
    const configuredAuth = createSupabaseAuth(supabaseConfig);
    await migrateLocalStorageToIndexedDB({
      onMigration(raw) {
        rawState = raw;
        if (raw !== null) {
          storageStatus = "Memigrasikan data lokal ke IndexedDB…";
          renderApp();
        }
      }
    });
    if (!configuredAuth) {
      accountState = { status: "unconfigured", message: "Konfigurasi akun Supabase belum lengkap." };
      if (!(await isLegacyWorkspaceClaimed())) {
        const { state, pendingCount } = await getWorkspaceView(LOCAL_WORKSPACE_ID);
        workspaceSession = localWorkspaceSession;
        acceptWorkspaceState(state, pendingCount);
      }
    } else {
      accountAuth = createAccountController({
        ...configuredAuth, storage: window.localStorage, onChange: handleAccountChange
      });
      supabaseClient = configuredAuth.client;
      window.addEventListener("storage", (event) => accountAuth.handleStorageChange(event.key));
      window.addEventListener("online", () => void accountAuth.restore());
      window.addEventListener("offline", () => {
        void accountAuth.restore();
        void cloudSync?.sync();
      });
      window.setInterval(() => {
        if (accountCandidate) void accountAuth.restore();
      }, 60_000);
      const url = new URL(window.location.href);
      if (url.searchParams.has("recovery")) {
        const code = url.searchParams.get("code");
        for (const key of ["code", "recovery", "error", "error_code", "error_description"]) url.searchParams.delete(key);
        url.hash = "";
        window.history.replaceState(null, "", url.href);
        await accountAuth.recover(code);
      } else {
        await accountAuth.restore();
      }
    }
    window.addEventListener("focus", () => {
      if (accountCandidate) void accountAuth.restore();
      void refreshIndexedReadModel();
      cloudSync?.schedule(0);
    });
    window.addEventListener("pageshow", () => cloudSync?.schedule(0));
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") cloudSync?.schedule(0);
    });
  } catch (error) {
    // Once account authentication is configured, diagnostics never offer the legacy raw data.
    if (!supabaseConfig.url && !supabaseConfig.publishableKey && rawState === null) {
      try { rawState = window.localStorage.getItem("pjokTeacherAssistant.state"); } catch {}
    }
    startupIssue = {
      stage: "storage-init", status: "indexeddb_error",
      rawState: !supabaseConfig.url && !supabaseConfig.publishableKey ? rawState : null,
      error
    };
  } finally {
    storageStarting = false;
    renderApp();
  }
}

async function refreshIndexedReadModel() {
  const lease = workspaceSession;
  if (!isWorkspaceSession(lease)) return;
  try {
    const { state, pendingCount } = await getWorkspaceView(lease.workspaceId);
    if (!isWorkspaceSession(lease)) return;
    acceptWorkspaceState(state, pendingCount);
    if (settingsActiveTab === "backup" && appState.currentScreen === SCREENS.settings) renderApp();
  } catch (error) {
    if (isWorkspaceSession(lease)) showToast("Gagal membaca penyimpanan. " + formatSafeStartupError(error), 4000);
  }
}

export const storageInitialization = usesIndexedDB ? startIndexedStorage() : Promise.resolve();

if (typeof window !== "undefined") {
  window.addEventListener("online", () => {
    renderApp();
    cloudSync?.schedule(0);
  });
  window.addEventListener("offline", () => renderApp());

  if (!usesIndexedDB && !startupIssue && initialStorageLoad.status === "ok" && initialStorageLoad.needsMigration) {
    const migRes = runSafeStartupMigration(initialStorageLoad);
    if (!migRes.success) {
      startupIssue = {
        stage: "storage-init",
        status: migRes.status || "migration_failed",
        rawState: migRes.rawState || initialStorageLoad.rawState,
        error: migRes.error || new Error("Gagal menyimpan hasil migrasi skema data lokal.")
      };
    } else if (migRes.state) {
      appState = migRes.state;
    }
  }
  renderApp();
  if (!isNativeAndroid()) {
    registerServiceWorker();
  }
}
