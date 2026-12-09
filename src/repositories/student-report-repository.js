import { createStudentReport } from "../data/models.js";
import { COLLECTIONS } from "../data/schema.js";
import { BaseRepository } from "./base-repository.js";

export class StudentReportRepository extends BaseRepository {
  constructor(storage) {
    super({
      collectionName: COLLECTIONS.studentReports,
      createEntity: createStudentReport,
      ...storage
    });
  }

  findByStudentAndContext({ studentId, classId, academicYearId = null, semesterId = null } = {}) {
    if (!studentId || !classId) return null;
    return (
      this.list().find(
        (r) =>
          r.studentId === studentId &&
          r.classId === classId &&
          (r.academicYearId || null) === (academicYearId || null) &&
          (r.semesterId || null) === (semesterId || null)
      ) || null
    );
  }

  upsertForStudent(report) {
    if (!report || !report.studentId || !report.classId) {
      return {
        success: false,
        report: null,
        error: new Error("studentId dan classId wajib diisi.")
      };
    }

    const state = this.loadState();
    const existing = Array.isArray(state.studentReports) ? [...state.studentReports] : [];
    const resolvedAcademicYearId = report.academicYearId || state.activeAcademicYearId || null;
    const resolvedSemesterId = report.semesterId || state.activeSemesterId || null;

    const idx = existing.findIndex(
      (r) =>
        r.studentId === report.studentId &&
        r.classId === report.classId &&
        (r.academicYearId || null) === resolvedAcademicYearId &&
        (r.semesterId || null) === resolvedSemesterId
    );

    const prevRecord = idx >= 0 ? existing[idx] : null;
    const now = new Date().toISOString();
    const resolvedAiMetadata =
      report.aiMetadata && typeof report.aiMetadata === "object"
        ? { ...report.aiMetadata }
        : prevRecord?.aiMetadata
          ? { ...prevRecord.aiMetadata }
          : null;

    const record = createStudentReport({
      ...report,
      id: report.id || prevRecord?.id,
      academicYearId: resolvedAcademicYearId,
      semesterId: resolvedSemesterId,
      generatedAt: report.generatedAt || prevRecord?.generatedAt || now,
      createdAt: prevRecord?.createdAt || report.createdAt || now,
      updatedAt: now,
      ...(resolvedAiMetadata ? { aiMetadata: resolvedAiMetadata } : {})
    });

    if (idx >= 0) {
      existing[idx] = record;
    } else {
      existing.push(record);
    }

    const saveResult = this.saveState(
      {
        ...state,
        studentReports: existing
      },
      state && Number.isFinite(Number(state._storageRevision))
        ? { expectedRevision: state._storageRevision }
        : {}
    );

    const isSuccess = Boolean(saveResult && saveResult.success !== false && !saveResult.error);
    return {
      success: isSuccess,
      report: isSuccess ? record : null,
      error: isSuccess ? null : (saveResult?.error || new Error("Gagal menyimpan laporan siswa."))
    };
  }
}
