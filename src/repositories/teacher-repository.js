import { createTeacher } from "../data/models.js";
import { COLLECTIONS } from "../data/schema.js";
import { BaseRepository } from "./base-repository.js";

export class TeacherRepository extends BaseRepository {
  constructor(storage) {
    super({
      collectionName: COLLECTIONS.teachers,
      createEntity: createTeacher,
      ...storage
    });
  }

  get() {
    const list = this.list();
    if (list.length > 0) {
      return list[0];
    }
    return null;
  }

  save(data) {
    const state = this.loadState();
    const existing = (state[this.collectionName] || [])[0];
    const updated = createTeacher({
      ...existing,
      ...data,
      id: existing?.id || data.id || "teacher-singleton",
      createdAt: existing?.createdAt
    });
    const res = this.persistCollection(state, [updated]);
    if (res && res.success === false) {
      return Object.assign({ ...(existing || {}) }, {
        success: false,
        data: null,
        error: res.error || new Error("Gagal menyimpan data guru.")
      });
    }
    return Object.assign(updated, {
      success: true,
      data: updated,
      error: null
    });
  }
}
