import { createClassRoom } from "../data/models.js";
import { COLLECTIONS } from "../data/schema.js";
import { BaseRepository } from "./base-repository.js";

export class ClassRepository extends BaseRepository {
  constructor(storage) {
    super({
      collectionName: COLLECTIONS.classes,
      createEntity: createClassRoom,
      ...storage
    });
  }

  getActiveClasses() {
    return this.list().filter((c) => c.status !== "archived");
  }

  getArchivedClasses() {
    return this.list().filter((c) => c.status === "archived");
  }

  create(input) {
    const state = this.loadState();
    const entity = this.createEntity(input);
    const classes = [...(state.classes || []), entity];
    const revOpt = Number.isFinite(Number(state._storageRevision)) ? { expectedRevision: state._storageRevision } : {};
    const result = this.saveState({
      ...state,
      classes
    }, revOpt);
    const saveSuccess = Boolean(result && (result.success !== false));
    if (!saveSuccess) {
      return Object.assign([...(state.classes || [])], {
        success: false,
        data: null,
        error: result?.error || new Error("Gagal menyimpan data kelas.")
      });
    }
    return Object.assign([...classes], {
      success: true,
      data: entity,
      error: null
    });
  }

  update(id, input) {
    const state = this.loadState();
    const target = (state.classes || []).find((c) => c.id === id);
    if (!target) {
      return Object.assign([...(state.classes || [])], {
        success: false,
        data: null,
        error: new Error("Kelas tidak ditemukan.")
      });
    }
    let updatedEntity = null;
    const classes = (state.classes || []).map((c) => {
      if (c.id !== id) return c;
      updatedEntity = this.createEntity({
        ...c,
        ...input,
        id: c.id,
        createdAt: c.createdAt
      });
      return updatedEntity;
    });
    const revOpt = Number.isFinite(Number(state._storageRevision)) ? { expectedRevision: state._storageRevision } : {};
    const result = this.saveState({
      ...state,
      classes
    }, revOpt);
    const saveSuccess = Boolean(result && (result.success !== false));
    if (!saveSuccess) {
      return Object.assign([...(state.classes || [])], {
        success: false,
        data: null,
        error: result?.error || new Error("Gagal memperbarui data kelas.")
      });
    }
    return Object.assign([...classes], {
      success: true,
      data: updatedEntity,
      error: null
    });
  }

  archiveClass(classId) {
    const state = this.loadState();
    const targetClass = (state.classes || []).find((c) => c.id === classId);
    if (!targetClass) {
      return { success: false, data: null, error: new Error("Kelas tidak ditemukan.") };
    }
    const classes = (state.classes || []).map((c) =>
      c.id === classId ? { ...c, status: "archived", updatedAt: new Date().toISOString() } : c
    );
    // Deactivate schedules associated with this class
    const schedules = (state.schedules || []).map((s) =>
      s.classId === classId ? { ...s, active: false } : s
    );
    const nextState = {
      ...state,
      classes,
      schedules
    };
    const revOpt = Number.isFinite(Number(state._storageRevision)) ? { expectedRevision: state._storageRevision } : {};
    const result = this.saveState(nextState, revOpt);
    const saveSuccess = Boolean(result && (result.success !== false));
    const updatedClass = classes.find((c) => c.id === classId) || null;
    return {
      success: saveSuccess,
      data: saveSuccess ? updatedClass : null,
      error: saveSuccess ? null : (result?.error || new Error("Gagal mengarsipkan kelas."))
    };
  }

  restoreClass(classId) {
    const state = this.loadState();
    const targetClass = (state.classes || []).find((c) => c.id === classId);
    if (!targetClass) {
      return { success: false, data: null, error: new Error("Kelas tidak ditemukan.") };
    }
    const classes = (state.classes || []).map((c) =>
      c.id === classId ? { ...c, status: "active", updatedAt: new Date().toISOString() } : c
    );
    // Do not automatically reactivate old schedules per requirements
    const nextState = {
      ...state,
      classes
    };
    const revOpt = Number.isFinite(Number(state._storageRevision)) ? { expectedRevision: state._storageRevision } : {};
    const result = this.saveState(nextState, revOpt);
    const saveSuccess = Boolean(result && (result.success !== false));
    const updatedClass = classes.find((c) => c.id === classId) || null;
    return {
      success: saveSuccess,
      data: saveSuccess ? updatedClass : null,
      error: saveSuccess ? null : (result?.error || new Error("Gagal memulihkan kelas."))
    };
  }

  delete(classId) {
    return this.deleteCascade(classId);
  }

  deleteCascade(classId) {
    const state = this.loadState();
    const targetClass = (state.classes || []).find((c) => c.id === classId);
    if (!targetClass) {
      return { success: false, data: null, error: new Error("Kelas tidak ditemukan.") };
    }

    const classStudents = (state.students || []).filter((s) => s.classId === classId);
    const studentIds = new Set(classStudents.map(s => s.id));

    const sessions = (state.sessions || []).filter((sess) => sess.classId === classId);
    const sessionIds = new Set(sessions.map(sess => sess.id));

    const assessmentSessions = (state.assessmentSessions || []).filter(
      (as) => as.classId === classId || sessionIds.has(as.sessionId)
    );
    const assessmentSessionIds = new Set(assessmentSessions.map(as => as.id));

    const attendance = (state.attendanceRecords || []).filter(
      (r) => studentIds.has(r.studentId) || sessionIds.has(r.sessionId) || r.classId === classId
    );
    const assessmentResults = (state.assessmentResults || []).filter(
      (r) => studentIds.has(r.studentId) || sessionIds.has(r.sessionId) || assessmentSessionIds.has(r.assessmentSessionId) || r.classId === classId
    );
    const growth = (state.growthRecords || []).filter(
      (r) => studentIds.has(r.studentId) || r.classId === classId
    );
    const observations = (state.studentObservations || []).filter(
      (r) => studentIds.has(r.studentId) || sessionIds.has(r.sessionId) || r.classId === classId
    );
    const reports = (state.studentReports || []).filter(
      (r) => studentIds.has(r.studentId) || r.classId === classId
    );
    const schedules = (state.schedules || []).filter(
      (s) => s.classId === classId
    );

    const hasHistory = classStudents.length > 0 ||
      sessions.length > 0 ||
      assessmentSessions.length > 0 ||
      attendance.length > 0 ||
      assessmentResults.length > 0 ||
      growth.length > 0 ||
      observations.length > 0 ||
      reports.length > 0 ||
      schedules.length > 0;

    if (hasHistory) {
      return {
        success: false,
        data: null,
        classes: state.classes || [],
        error: new Error(`Kelas "${targetClass.name || classId}" tidak dapat dihapus karena memiliki siswa atau riwayat akademik terkait. Gunakan fitur Arsip Kelas (Archive) sebagai alternatif yang aman.`)
      };
    }

    const classes = (state.classes || []).filter((c) => c.id !== classId);
    const nextState = {
      ...state,
      classes
    };
    const revOpt = Number.isFinite(Number(state._storageRevision)) ? { expectedRevision: state._storageRevision } : {};
    const result = this.saveState(nextState, revOpt);
    const saveSuccess = Boolean(result && (result.success !== false));

    return {
      success: saveSuccess,
      data: saveSuccess ? targetClass : null,
      classes: saveSuccess ? classes : (state.classes || []),
      error: saveSuccess ? null : (result?.error || new Error("Gagal menghapus kelas."))
    };
  }
}
