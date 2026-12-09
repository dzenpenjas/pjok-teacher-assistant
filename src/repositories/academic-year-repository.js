import { createAcademicYear } from "../data/models.js";
import { COLLECTIONS } from "../data/schema.js";
import { BaseRepository } from "./base-repository.js";

export class AcademicYearRepository extends BaseRepository {
  constructor(storage) {
    super({
      collectionName: COLLECTIONS.academicYears,
      createEntity: createAcademicYear,
      ...storage
    });
  }

  getActive() {
    const state = this.loadState();
    if (state.activeAcademicYearId) {
      const year = this.findById(state.activeAcademicYearId);
      if (year) return year;
    }
    const list = this.list();
    return list.find((y) => y.isActive) || list[0] || null;
  }

  create(input) {
    const state = this.loadState();
    const entity = this.createEntity(input);
    const shouldActivate = Boolean(entity.isActive) || !state.activeAcademicYearId;
    const nextEntity = { ...entity, isActive: shouldActivate };

    const list = (state.academicYears || []).map((y) =>
      shouldActivate ? { ...y, isActive: false } : y
    );
    list.push(nextEntity);

    const saveResult = this.saveState(
      {
        ...state,
        academicYears: list,
        activeAcademicYearId: shouldActivate ? nextEntity.id : state.activeAcademicYearId
      },
      state && Number.isFinite(Number(state._storageRevision))
        ? { expectedRevision: state._storageRevision }
        : {}
    );

    if (saveResult && saveResult.success === false) {
      return Object.assign([...(state.academicYears || [])], {
        success: false,
        data: null,
        error: saveResult.error || new Error("Gagal menyimpan tahun ajaran.")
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
    const exists = (state.academicYears || []).some((y) => y.id === id);
    if (!exists) {
      return {
        success: false,
        data: null,
        error: new Error("Tahun ajaran tidak ditemukan.")
      };
    }

    const now = new Date().toISOString();
    const list = (state.academicYears || []).map((y) => ({
      ...y,
      isActive: y.id === id,
      updatedAt: y.id === id || y.isActive ? now : y.updatedAt
    }));
    const nextState = {
      ...state,
      academicYears: list,
      activeAcademicYearId: id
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
        error: saveResult.error || new Error("Gagal mengaktifkan tahun ajaran.")
      };
    }
    const target = list.find((y) => y.id === id) || null;
    return Object.assign(target, { success: true, data: target, error: null });
  }

  delete(id) {
    const state = this.loadState();
    const remaining = (state.academicYears || []).filter((y) => y.id !== id);
    let nextActiveYearId = state.activeAcademicYearId;

    if (nextActiveYearId === id || (nextActiveYearId && !remaining.some((y) => y.id === nextActiveYearId))) {
      const fallback = remaining.find((y) => y.isActive) || remaining[0] || null;
      nextActiveYearId = fallback ? fallback.id : null;
    }

    const syncedYears = remaining.map((y) => ({
      ...y,
      isActive: Boolean(nextActiveYearId && y.id === nextActiveYearId)
    }));

    const saveResult = this.saveState(
      {
        ...state,
        academicYears: syncedYears,
        activeAcademicYearId: nextActiveYearId
      },
      state && Number.isFinite(Number(state._storageRevision))
        ? { expectedRevision: state._storageRevision }
        : {}
    );

    if (saveResult && saveResult.success === false) {
      return Object.assign([...(state.academicYears || [])], {
        success: false,
        error: saveResult.error || new Error("Gagal menghapus tahun ajaran.")
      });
    }

    return Object.assign([...syncedYears], {
      success: true,
      error: null
    });
  }
}
