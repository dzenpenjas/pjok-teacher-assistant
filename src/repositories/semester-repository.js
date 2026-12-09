import { createSemester } from "../data/models.js";
import { COLLECTIONS } from "../data/schema.js";
import { BaseRepository } from "./base-repository.js";

export class SemesterRepository extends BaseRepository {
  constructor(storage) {
    super({
      collectionName: COLLECTIONS.semesters,
      createEntity: createSemester,
      ...storage
    });
  }

  getActive() {
    const state = this.loadState();
    if (state.activeSemesterId) {
      const sem = this.findById(state.activeSemesterId);
      if (sem) return sem;
    }
    const list = this.list();
    return list.find((s) => s.isActive) || list[0] || null;
  }

  create(input) {
    const state = this.loadState();
    const entity = this.createEntity(input);
    const shouldActivate = Boolean(entity.isActive) || !state.activeSemesterId;
    const nextEntity = { ...entity, isActive: shouldActivate };

    const list = (state.semesters || []).map((s) =>
      shouldActivate ? { ...s, isActive: false } : s
    );
    list.push(nextEntity);

    const saveResult = this.saveState(
      {
        ...state,
        semesters: list,
        activeSemesterId: shouldActivate ? nextEntity.id : state.activeSemesterId
      },
      state && Number.isFinite(Number(state._storageRevision))
        ? { expectedRevision: state._storageRevision }
        : {}
    );

    if (saveResult && saveResult.success === false) {
      return Object.assign([...(state.semesters || [])], {
        success: false,
        data: null,
        error: saveResult.error || new Error("Gagal menyimpan semester.")
      });
    }

    return Object.assign([...list], {
      success: true,
      data: nextEntity,
      error: null
    });
  }

  setActive(id) {
    const state = this.loadState();
    const exists = (state.semesters || []).some((s) => s.id === id);
    if (!exists) {
      return {
        success: false,
        data: null,
        error: new Error("Semester tidak ditemukan.")
      };
    }

    const now = new Date().toISOString();
    const list = (state.semesters || []).map((s) => ({
      ...s,
      isActive: s.id === id,
      updatedAt: s.id === id || s.isActive ? now : s.updatedAt
    }));
    const nextState = {
      ...state,
      semesters: list,
      activeSemesterId: id
    };
    const saveResult = this.saveState(
      nextState,
      state && Number.isFinite(Number(state._storageRevision))
        ? { expectedRevision: state._storageRevision }
        : {}
    );
    if (saveResult && saveResult.success === false) {
      return {
        success: false,
        data: null,
        error: saveResult.error || new Error("Gagal mengaktifkan semester.")
      };
    }
    const target = list.find((s) => s.id === id) || null;
    return Object.assign(target, { success: true, data: target, error: null });
  }

  delete(id) {
    const state = this.loadState();
    const remaining = (state.semesters || []).filter((s) => s.id !== id);
    let nextActiveSemId = state.activeSemesterId;

    if (nextActiveSemId === id || (nextActiveSemId && !remaining.some((s) => s.id === nextActiveSemId))) {
      const sameYear = remaining.filter((s) => s.academicYearId === state.activeAcademicYearId);
      const fallback =
        sameYear.find((s) => s.isActive) ||
        sameYear[0] ||
        remaining.find((s) => s.isActive) ||
        remaining[0] ||
        null;
      nextActiveSemId = fallback ? fallback.id : null;
    }

    const syncedSemesters = remaining.map((s) => ({
      ...s,
      isActive: Boolean(nextActiveSemId && s.id === nextActiveSemId)
    }));

    const saveResult = this.saveState(
      {
        ...state,
        semesters: syncedSemesters,
        activeSemesterId: nextActiveSemId
      },
      state && Number.isFinite(Number(state._storageRevision))
        ? { expectedRevision: state._storageRevision }
        : {}
    );

    if (saveResult && saveResult.success === false) {
      return Object.assign([...(state.semesters || [])], {
        success: false,
        error: saveResult.error || new Error("Gagal menghapus semester.")
      });
    }

    return Object.assign([...syncedSemesters], {
      success: true,
      error: null
    });
  }
}
