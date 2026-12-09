import { createStudent } from "../data/models.js";
import { COLLECTIONS } from "../data/schema.js";
import { BaseRepository } from "./base-repository.js";

export class StudentRepository extends BaseRepository {
  constructor(storage) {
    super({
      collectionName: COLLECTIONS.students,
      createEntity: createStudent,
      ...storage
    });
  }

  findByClass(classId) {
    return this.list().filter((student) => student.classId === classId);
  }

  delete(studentId) {
    return this.deleteCascade(studentId);
  }

  deleteCascade(studentId) {
    const state = this.loadState();
    const student = (state.students || []).find(s => s.id === studentId);
    if (!student) {
      return { success: false, data: null, error: new Error("Siswa tidak ditemukan.") };
    }

    const hasAssessments = (state.assessmentResults || []).some(r => r.studentId === studentId);
    const hasReports = (state.studentReports || []).some(r => r.studentId === studentId);
    const hasAttendance = (state.attendanceRecords || []).some(r => r.studentId === studentId);
    const hasGrowth = (state.growthRecords || []).some(r => r.studentId === studentId);
    const hasObservations = (state.studentObservations || []).some(r => r.studentId === studentId);
    const hasNotes = (state.studentNotes || []).some(r => r.studentId === studentId || (student.noteIds || []).includes(r.id));

    if (hasAssessments || hasReports || hasAttendance || hasGrowth || hasObservations || hasNotes) {
      return {
        success: false,
        data: null,
        error: new Error(`Siswa "${student.name || studentId}" tidak dapat dihapus karena memiliki riwayat asesmen, laporan, absensi, pertumbuhan, atau catatan historis terkait. Pertahankan data historis atau arsipkan kelas terkait.`)
      };
    }

    const students = (state.students || []).filter((s) => s.id !== studentId);
    const nextState = {
      ...state,
      students
    };
    const revOpt = Number.isFinite(Number(state._storageRevision)) ? { expectedRevision: state._storageRevision } : {};
    const result = this.saveState(nextState, revOpt);
    const saveSuccess = Boolean(result && result.success !== false);

    return {
      success: saveSuccess,
      data: saveSuccess ? student : null,
      error: saveSuccess ? null : (result?.error || new Error("Gagal menghapus data siswa."))
    };
  }
}
