import { calculateBmi } from "../data/models.js";
import { createStudentAvatar } from "./student-avatar.js";
import { openCameraModal } from "./camera-modal.js";
import { ICONS } from "./icons.js";
import { createField, createSelectField, formToObject, recordEdit } from "./form-controls.js";
import { showToast, showConfirmModal } from "./feedback.js";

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

export function renderStudentDetailModal(studentId, context, onClose) {
  const backdrop = createElement("div", "modal-backdrop");
  const modal = createElement("div", "modal-card");

  const student = (context.students || []).find((s) => s.id === studentId);
  if (!student) {
    backdrop.append(modal);
    modal.append(createElement("p", "empty-copy", "Data siswa tidak ditemukan."));
    const closeBtn = createElement("button", "primary-action compact-action", "Tutup");
    closeBtn.addEventListener("click", onClose);
    modal.append(closeBtn);
    return backdrop;
  }

  const classRoom = (context.classes || []).find((c) => c.id === student.classId);
  const tags = context.tags || [];
  const growthRecords = (context.growthRecords || []).filter((g) => g.studentId === student.id).sort((a, b) => (a.date > b.date ? 1 : -1));
  const attendanceRecords = (context.attendanceRecords || []).filter((a) => a.studentId === student.id);
  const assessmentResults = (context.assessmentResults || []).filter((r) => r.studentId === student.id);
  const definitions = context.assessmentDefinitions || [];
  const observations = (context.observations || []).filter((o) => o.studentId === student.id);

  // Close Button Top Right
  const headerRow = createElement("div", "modal-header-row");
  const studentHeader = createElement("div", "modal-student-identity");
  
  const avatarWrapper = createElement("div", "modal-avatar-wrapper");
  const avatar = createStudentAvatar(student, "modal-avatar profile-avatar-main");
  avatarWrapper.append(avatar);

  const changePhotoBtn = createElement("button", "avatar-camera-btn");
  changePhotoBtn.type = "button";
  changePhotoBtn.setAttribute("aria-label", "Ganti foto siswa");
  changePhotoBtn.title = "Ambil/ganti foto siswa";
  changePhotoBtn.append(ICONS.camera(16));
  changePhotoBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    openCameraModal({
      title: `Foto: ${student.name}`,
      onCapture: async (newPhoto) => {
        if (context.actions?.updateStudent) {
          let result = context.actions.updateStudent(student.id, ...recordEdit(student, { photo: newPhoto }, { photo: student.photo || "" }));
          if (result?.then) result = await result;
          if (result?.error?.code === "RECORD_EDIT_CONFLICT") return;
          if (result?.success === true) {
            const updatedAvatar = createStudentAvatar({ ...student, photo: newPhoto }, "modal-avatar profile-avatar-main");
            avatar.replaceWith(updatedAvatar);
            return;
          }
        }
        showToast("Penyimpanan gagal.\n\nData belum berhasil disimpan ke perangkat.\nKemungkinan ruang penyimpanan browser penuh atau tidak tersedia.");
      }
    });
  });
  avatarWrapper.append(changePhotoBtn);

  const genderLabel = student.gender === "female" ? "Perempuan" : student.gender === "male" ? "Laki-laki" : "-";
  const textGroup = createElement("div", "modal-identity-text");
  textGroup.append(createElement("h2", "modal-student-name", student.name));
  textGroup.append(
    createElement(
      "span",
      "modal-student-sub",
      `${classRoom?.name || "Tanpa Kelas"} • NIS: ${student.studentNumber || "-"} • ${genderLabel}`
    )
  );

  const headerActions = createElement("div", "flex items-center gap-2 mt-2");
  const editBtn = createElement("button", "btn-tool btn-tool-primary text-xs py-1 px-2");
  editBtn.textContent = "✏️ Edit Profil";
  editBtn.addEventListener("click", () => {
    identitySection.open = true;
    identitySection.scrollIntoView({ behavior: "smooth" });
  });

  const deleteBtn = createElement("button", "btn-tool text-red-600 dark:text-red-400 text-xs py-1 px-2");
  deleteBtn.textContent = "🗑️ Hapus Siswa";
  deleteBtn.addEventListener("click", async () => {
    const confirmDelete = await showConfirmModal({
      title: "Hapus Siswa Permanen",
      message: `Hapus siswa "${student.name || "ini"}" permanen?\n\nSeluruh riwayat absensi, hasil tes penilaian fisik, grafik pertumbuhan, draf laporan, dan observasi siswa ini akan dihapus secara permanen.`,
      confirmText: "Hapus Permanen",
      cancelText: "Batal",
      danger: true
    });
    if (!confirmDelete) {
      return;
    }
    if (context.actions?.deleteStudent) {
      let result = context.actions.deleteStudent(student.id, true);
      if (result?.then) result = await result;
      if (result && result.success) {
        if (typeof onClose === "function") {
          onClose();
        }
        showToast("Siswa berhasil dihapus");
      } else if (result && !result.cancelled) {
        showToast(result?.error?.message || "Penghapusan gagal: data tidak dapat dihapus ke penyimpanan perangkat.");
      }
    }
  });
  headerActions.append(editBtn, deleteBtn);
  textGroup.append(headerActions);

  // Tag list
  const tagsWrap = createElement("div", "student-tags-inline");
  if (Array.isArray(student.tagIds)) {
    student.tagIds.forEach((tagId) => {
      const tagObj = tags.find((t) => t.id === tagId);
      if (tagObj) {
        const tagEl = createElement("span", "mini-tag", tagObj.name);
        if (tagObj.color) {
          tagEl.style.borderColor = tagObj.color;
          tagEl.style.color = tagObj.color;
        }
        tagsWrap.append(tagEl);
      }
    });
  }
  textGroup.append(tagsWrap);
  studentHeader.append(avatarWrapper, textGroup);

  const closeBtn = createElement("button", "modal-close-btn");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "Tutup modal");
  closeBtn.append(ICONS.close(20));
  closeBtn.addEventListener("click", onClose);

  headerRow.append(studentHeader, closeBtn);
  modal.append(headerRow);

  // Identity & Physical Quick Meta Bar
  const profileMetaBar = createElement("div", "profile-meta-bar");
  if (student.birthDate) {
    profileMetaBar.append(createElement("span", "profile-meta-chip", `Lahir: ${student.birthDate}`));
  }
  const studentNotes = (context.studentNotes || context.notes || []).filter(
    (n) => (student.noteIds || []).includes(n.id) || n.studentId === student.id
  );
  if (studentNotes.length > 0) {
    profileMetaBar.append(createElement("span", "profile-meta-chip profile-note-chip", `Catatan: ${studentNotes[0].text}`));
  }
  if ((profileMetaBar.children?.length || 0) > 0) {
    modal.append(profileMetaBar);
  }

  // Identity Form (Collapsible/Accordion)
  const identitySection = createElement("details", "activity-add-accordion student-identity-section");
  const idSummary = createElement("summary", "activity-add-summary", "✏️ Edit Identitas Siswa");
  const idForm = createElement("form", "master-form student-identity-form");

  idForm.append(
    createField({ label: "Nama Lengkap", name: "name", value: student.name || "", required: true }),
    createSelectField({
      label: "Kelas",
      name: "classId",
      value: student.classId || "",
      options: (context.classes || []).map((c) => ({ value: c.id, label: c.name }))
    }),
    createField({ label: "NIS", name: "studentNumber", value: student.studentNumber || "" }),
    createSelectField({
      label: "Jenis Kelamin",
      name: "gender",
      value: student.gender || "male",
      options: [
        { value: "male", label: "Laki-laki" },
        { value: "female", label: "Perempuan" }
      ]
    }),
    createField({ label: "Tanggal Lahir", name: "birthDate", type: "date", value: student.birthDate || "" })
  );

  const saveBtn = createElement("button", "primary-action compact-action", "Simpan Profil");
  saveBtn.type = "submit";
  idForm.append(saveBtn);

  idForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const data = formToObject(idForm);
    if (context.actions?.updateStudent) {
      const displayed = {
        name: (student.name || "").trim(),
        classId: (context.classes || []).some((entry) => entry.id === student.classId)
          ? student.classId
          : context.classes?.[0]?.id || "",
        studentNumber: (student.studentNumber || "").trim(),
        gender: student.gender === "female" ? "female" : "male",
        birthDate: student.birthDate || ""
      };
      let result = context.actions.updateStudent(student.id, ...recordEdit(student, {
        name: data.name?.trim() || student.name,
        classId: data.classId || "",
        studentNumber: (data.studentNumber || "").trim(),
        gender: data.gender || displayed.gender,
        birthDate: data.birthDate || ""
      }, displayed));
      if (result?.then) result = await result;
      if (result?.error?.code === "RECORD_EDIT_CONFLICT") return;
      if (result?.success === true) {
        showToast("Profil tersimpan");
        return;
      }
    }
    showToast("Penyimpanan gagal.\n\nData belum berhasil disimpan ke perangkat.\nKemungkinan ruang penyimpanan browser penuh atau tidak tersedia.");
  });

  identitySection.append(idSummary, idForm);
  modal.append(identitySection);

  // MODAL TABS
  const navTabs = createElement("div", "modal-nav-tabs");
  const tabBody = createElement("div", "modal-tab-body");

  let activeTab = "growth"; // growth, attendance, assessment, observations

  const modalTabs = [
    { id: "growth", label: "Pemeriksaan Pertumbuhan", icon: () => ICONS.chart(16) },
    { id: "attendance", label: "Absensi", icon: () => ICONS.calendar(16) },
    { id: "assessment", label: "Nilai & Tes", icon: () => ICONS.target(16) },
    { id: "observations", label: "Observasi", icon: () => ICONS.clipboardCheck(16) }
  ];

  modalTabs.forEach((t) => {
    const btn = createElement(
      "button",
      `modal-tab-btn ${t.id === activeTab ? "is-active" : ""}`
    );
    btn.type = "button";
    btn.dataset.tab = t.id;
    btn.append(t.icon(), document.createTextNode(` ${t.label}`));
    btn.addEventListener("click", () => {
      activeTab = t.id;
      renderActiveTab();
    });
    navTabs.append(btn);
  });

  modal.append(navTabs, tabBody);

  function renderActiveTab() {
    tabBody.replaceChildren();
    navTabs.querySelectorAll(".modal-tab-btn").forEach((b) => {
      b.classList.toggle("is-active", b.dataset.tab === activeTab);
    });

    if (activeTab === "growth") {
      renderGrowthTab();
    } else if (activeTab === "attendance") {
      renderAttendanceTab();
    } else if (activeTab === "assessment") {
      renderAssessmentTab();
    } else if (activeTab === "observations") {
      renderObservationsTab();
    }
  }

  // TAB 1: GROWTH TRACKING & BMI
  function renderGrowthTab() {
    const latest = growthRecords.length > 0 ? growthRecords[growthRecords.length - 1] : null;
    const height = latest?.heightCm || student.heightCm || null;
    const weight = latest?.weightKg || student.weightKg || null;
    const bmiCalc = calculateBmi(height, weight);

    const summaryCard = createElement("div", "growth-summary-card");
    const grid = createElement("div", "stats-grid");
    grid.append(
      createStatBox("Tinggi Badan", height ? `${height} cm` : "-"),
      createStatBox("Berat Badan", weight ? `${weight} kg` : "-"),
      createStatBox("Status IMT", bmiCalc.bmi ? `${bmiCalc.bmi} (${bmiCalc.category})` : "-")
    );
    summaryCard.append(grid);
    tabBody.append(summaryCard);

    // History Table
    const histSection = createElement("div", "growth-history-section");
    histSection.append(createElement("h3", "section-title-sm", "Riwayat Pengukuran"));

    if (growthRecords.length === 0) {
      histSection.append(createElement("p", "empty-copy", "Belum ada riwayat pengukuran pertumbuhan tersimpan."));
    } else {
      // Desktop / Tablet Table View
      const tableWrap = createElement("div", "growth-table-wrap");
      const table = createElement("table", "growth-table");
      const thead = createElement("thead");
      thead.innerHTML = `
        <tr>
          <th>Tanggal</th>
          <th>Tinggi</th>
          <th>Berat</th>
          <th>IMT</th>
          <th>Kategori</th>
          <th>Catatan</th>
        </tr>
      `;
      table.append(thead);

      const tbody = createElement("tbody");
      growthRecords.forEach((rec) => {
        const tr = createElement("tr");
        const b = calculateBmi(rec.heightCm, rec.weightKg);
        tr.innerHTML = `
          <td><strong>${rec.date || "-"}</strong></td>
          <td>${rec.heightCm ? `${rec.heightCm} cm` : "-"}</td>
          <td>${rec.weightKg ? `${rec.weightKg} kg` : "-"}</td>
          <td>${b.bmi || "-"}</td>
          <td><span class="bmi-badge bmi-${(b.category || "").toLowerCase().replace(/\s+/g, "-")}">${b.category}</span></td>
          <td>${rec.note || "-"}</td>
        `;
        tbody.append(tr);
      });
      table.append(tbody);
      tableWrap.append(table);
      histSection.append(tableWrap);

      // Mobile Card View (<=640px)
      const mobileCards = createElement("div", "growth-mobile-cards");
      growthRecords.forEach((rec) => {
        const b = calculateBmi(rec.heightCm, rec.weightKg);
        const card = createElement("div", "growth-history-card");

        const dateHeader = createElement("div", "growth-card-date", rec.date || "-");
        card.append(dateHeader);

        const rowsGrid = createElement("div", "growth-card-rows");

        const makeRow = (label, val, isBadge = false, badgeClass = "") => {
          const row = createElement("div", "growth-card-row");
          const l = createElement("span", "growth-row-label", label);
          row.append(l);
          if (isBadge) {
            const span = createElement("span", `bmi-badge ${badgeClass}`, val || "-");
            row.append(span);
          } else {
            const v = createElement("span", "growth-row-val", val || "-");
            row.append(v);
          }
          return row;
        };

        rowsGrid.append(makeRow("Tinggi", rec.heightCm ? `${rec.heightCm} cm` : "-"));
        rowsGrid.append(makeRow("Berat", rec.weightKg ? `${rec.weightKg} kg` : "-"));
        rowsGrid.append(makeRow("IMT", b.bmi ? String(b.bmi) : "-"));
        rowsGrid.append(makeRow("Kategori", b.category || "-", true, `bmi-${(b.category || "").toLowerCase().replace(/\s+/g, "-")}`));
        if (rec.note) {
          rowsGrid.append(makeRow("Catatan", rec.note));
        }

        card.append(rowsGrid);
        mobileCards.append(card);
      });
      histSection.append(mobileCards);
    }
    tabBody.append(histSection);

    // Info note that growth screening is done via class menu
    const infoNotice = createElement("div", "info-callout text-subtle");
    infoNotice.append(
      createElement("p", "screen-copy", "ℹ️ Pemeriksaan pertumbuhan dilakukan secara berkala melalui menu Kelas → Pemeriksaan Pertumbuhan.")
    );
    tabBody.append(infoNotice);
  }

  // TAB 2: ATTENDANCE HISTORY
  function renderAttendanceTab() {
    const total = attendanceRecords.length;
    let present = 0;
    let sick = 0;
    let excused = 0;
    let absent = 0;
    let late = 0;

    attendanceRecords.forEach((r) => {
      if (r.status === "present") present++;
      else if (r.status === "sick") sick++;
      else if (r.status === "excused") excused++;
      else if (r.status === "absent") absent++;
      else if (r.status === "late") late++;
    });

    const pct = total > 0 ? Math.round((present / total) * 100) : 0;

    const summary = createElement("div", "att-badges-wrap");
    summary.append(
      createStatBox("Persentase Hadir", `${pct}%`),
      createStatBox("Hadir", String(present)),
      createStatBox("Sakit", String(sick)),
      createStatBox("Izin", String(excused)),
      createStatBox("Alfa", String(absent))
    );
    tabBody.append(summary);

    const histList = createElement("div", "attendance-list");
    if (total === 0) {
      histList.append(createElement("p", "empty-copy", "Belum ada rekaman absensi untuk siswa ini."));
    } else {
      attendanceRecords.forEach((rec) => {
        const s = (context.sessions || []).find((sess) => sess.id === rec.sessionId);
        const item = createElement("div", "record-row");
        const left = createElement("div");
        left.append(createElement("strong", "", s ? `Sesi ${s.sessionNumber || "-"}: ${s.topic || "PJOK"}` : "Sesi Pembelajaran"));
        left.append(createElement("span", "", `Tanggal: ${s?.date || rec.recordedAt?.slice(0, 10) || "-"}`));
        
        const badge = createElement(
          "span",
          `att-status-badge status-${rec.status}`,
          getAttLabel(rec.status)
        );

        item.append(left, badge);
        histList.append(item);
      });
    }
    tabBody.append(histList);
  }

  // TAB 3: ASSESSMENT RESULTS HISTORY
  function renderAssessmentTab() {
    const list = createElement("div", "record-list");
    if (assessmentResults.length === 0) {
      list.append(createElement("p", "empty-copy", "Belum ada riwayat hasil tes atau penilaian untuk siswa ini."));
    } else {
      assessmentResults.forEach((res) => {
        const s = (context.sessions || []).find((sess) => sess.id === res.sessionId);
        const as = (context.assessmentSessions || []).find((a) => a.id === res.assessmentSessionId);
        const def = definitions.find((d) => d.id === as?.definitionId);

        const card = createElement("div", "assess-student-card is-scored");
        const topRow = createElement("div", "assess-card-header");
        
        const titleCol = createElement("div");
        titleCol.append(createElement("strong", "", def?.name || as?.title || "Penilaian PJOK"));
        titleCol.append(createElement("span", "student-nis", `Sesi: ${s?.topic || "-"} (${s?.date || res.recordedAt?.slice(0, 10)})`));

        const scoreBadge = createElement("span", "assess-score-badge badge-has-score", res.formattedValue || res.value);

        topRow.append(titleCol, scoreBadge);
        card.append(topRow);

        if (res.note) {
          card.append(createElement("p", "assess-desc", `Catatan: ${res.note}`));
        }

        list.append(card);
      });
    }
    tabBody.append(list);
  }

  // TAB 4: OBSERVATIONS & NOTES
  function renderObservationsTab() {
    const obsList = createElement("div", "record-list");
    if (observations.length === 0) {
      obsList.append(createElement("p", "empty-copy", "Belum ada catatan observasi khusus untuk siswa ini."));
    } else {
      observations.forEach((obs) => {
        const card = createElement("div", "record-row");
        const left = createElement("div");
        left.append(createElement("strong", "", `[${obs.type || "Umum"}] ${obs.recordedAt?.slice(0, 10) || ""}`));
        left.append(createElement("span", "", obs.text));
        card.append(left);
        obsList.append(card);
      });
    }
    tabBody.append(obsList);

    // Form to add observation
    const form = createElement("form", "master-form");
    const input = document.createElement("input");
    input.placeholder = "Tulis observasi (misal: potensi atletik, cedera pergelangan kaki)...";
    input.required = true;

    const typeSelect = document.createElement("select");
    [
      { v: "umum", l: "Catatan Umum" },
      { v: "potensi", l: "Bakat / Potensi" },
      { v: "evaluasi", l: "Perlu Bimbingan" },
      { v: "cedera", l: "Kesehatan / Cedera" }
    ].forEach((t) => {
      const o = document.createElement("option");
      o.value = t.v;
      o.textContent = t.l;
      typeSelect.append(o);
    });

    const submit = createElement("button", "primary-action compact-action", "Tambah Observasi");
    submit.type = "submit";

    form.append(input, typeSelect, submit);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (context.actions?.createObservation) {
        let res = context.actions.createObservation({
          studentId: student.id,
          text: input.value.trim(),
          type: typeSelect.value
        });
        if (res?.then) res = await res;
        if (res && res.success === false) {
          return;
        }
        input.value = "";
      }
    });

    tabBody.append(form);
  }

  renderActiveTab();
  backdrop.append(modal);
  return backdrop;
}

function createStatBox(label, value) {
  const item = createElement("div", "stat-item");
  item.append(createElement("strong", "", value));
  item.append(createElement("span", "", label));
  return item;
}

function getInitials(name = "") {
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() || "")
    .join("");
}

function getAttLabel(status) {
  const map = {
    present: "Hadir",
    late: "Terlambat",
    sick: "Sakit",
    excused: "Izin",
    absent: "Alfa"
  };
  return map[status] || status || "-";
}
