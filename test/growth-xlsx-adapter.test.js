import test from "node:test";
import assert from "node:assert/strict";
import * as xlsxModule from "xlsx";
import { createInitialState } from "../src/data/schema.js";
import {
  GROWTH_RECAP_SHEET_NAME,
  GROWTH_DETAIL_SHEET_NAME,
  GROWTH_REPORT_TITLE,
  GROWTH_DETAIL_HEADERS,
  collectClassGrowthHistory,
  pickLatestGrowthRecordForDate,
  generateGrowthExportFilename,
  generateGrowthScreeningWorkbook,
  exportGrowthScreeningToExcel
} from "../src/services/growth-xlsx-adapter.js";
import { renderClassesScreen } from "../src/ui/classes-screen.js";
import { installReportTestEnvironment } from "./helpers/report-test-environment.js";

const BASE_XLSX = xlsxModule.read ? xlsxModule : xlsxModule.default || xlsxModule;

function withMockedXlsx(overrides = {}) {
  const original = globalThis.XLSX;
  globalThis.XLSX = { ...BASE_XLSX, ...overrides };
  return () => {
    globalThis.XLSX = original;
  };
}

test("generateGrowthExportFilename uses dynamic class name without repeating 'Kelas'", () => {
  assert.equal(
    generateGrowthExportFilename({ name: "3B" }),
    "Rekap_Riwayat_Pertumbuhan_Kelas_3B.xlsx"
  );
  assert.equal(
    generateGrowthExportFilename({ name: "Kelas 3B" }),
    "Rekap_Riwayat_Pertumbuhan_Kelas_3B.xlsx"
  );
  assert.equal(
    generateGrowthExportFilename({ name: "Kelas Kelas 4A" }),
    "Rekap_Riwayat_Pertumbuhan_Kelas_4A.xlsx"
  );
});

test("collectClassGrowthHistory sorts dates oldest to newest, isolates class students, and never falls back to student profile TB/BB", () => {
  const students = [
    {
      id: "std-1",
      classId: "cls-3b",
      name: "Andi",
      studentNumber: "001",
      heightCm: "999",
      weightKg: "99"
    },
    {
      id: "std-2",
      classId: "cls-3b",
      name: "Budi",
      studentNumber: "002",
      heightCm: "140",
      weightKg: "35"
    }
  ];
  const growthRecords = [
    {
      id: "gr-other-class",
      studentId: "std-other",
      date: "2026-08-01",
      heightCm: "155",
      weightKg: "45",
      createdAt: "2026-08-01T08:00:00.000Z",
      updatedAt: "2026-08-01T08:00:00.000Z"
    },
    {
      id: "gr-dec",
      studentId: "std-1",
      date: "2026-12-12",
      heightCm: "135.5",
      weightKg: "31.25",
      createdAt: "2026-12-12T08:00:00.000Z",
      updatedAt: "2026-12-12T08:00:00.000Z"
    },
    {
      id: "gr-oct-1",
      studentId: "std-1",
      date: "2026-10-10",
      heightCm: "133",
      weightKg: "29.5",
      createdAt: "2026-10-10T07:00:00.000Z",
      updatedAt: "2026-10-10T07:00:00.000Z"
    },
    {
      id: "gr-oct-2",
      studentId: "std-1",
      date: "2026-10-10",
      heightCm: "134.2",
      weightKg: "30.1",
      createdAt: "2026-10-10T07:30:00.000Z",
      updatedAt: "2026-10-10T09:00:00.000Z"
    }
  ];

  const history = collectClassGrowthHistory({ students, growthRecords });

  // Must not include 2026-08-01 from std-other, and must sort ascending
  assert.deepEqual(history.dates, ["2026-10-10", "2026-12-12"]);
  assert.equal(history.totalRecords, 3);

  // Recap uses newest deterministic record on 2026-10-10 for std-1
  const andiRecap = history.recapRows[0];
  assert.equal(andiRecap.measurementsByDate["2026-10-10"].heightCm, 134.2);
  assert.equal(andiRecap.measurementsByDate["2026-10-10"].weightKg, 30.1);
  assert.equal(andiRecap.measurementsByDate["2026-12-12"].heightCm, 135.5);
  assert.equal(andiRecap.measurementsByDate["2026-12-12"].weightKg, 31.25);

  // std-2 has NO GrowthRecord -> must remain null (must NOT fall back to profile heightCm/weightKg)
  const budiRecap = history.recapRows[1];
  assert.equal(budiRecap.measurementsByDate["2026-10-10"].heightCm, null);
  assert.equal(budiRecap.measurementsByDate["2026-10-10"].weightKg, null);
  assert.equal(budiRecap.measurementsByDate["2026-12-12"].heightCm, null);
  assert.equal(budiRecap.measurementsByDate["2026-12-12"].weightKg, null);

  // Detail preserves ALL 3 records chronologically, including both records on 2026-10-10
  assert.equal(history.detailRows.length, 3);
  assert.equal(history.detailRows[0].date, "2026-10-10");
  assert.equal(history.detailRows[0].heightCm, 133);
  assert.equal(history.detailRows[1].date, "2026-10-10");
  assert.equal(history.detailRows[1].heightCm, 134.2);
  assert.equal(history.detailRows[2].date, "2026-12-12");
  assert.equal(history.detailRows[2].heightCm, 135.5);

  assert.equal(pickLatestGrowthRecordForDate(growthRecords, "std-1", "2026-10-10")?.id, "gr-oct-2");
});

test("generateGrowthScreeningWorkbook builds REKAP PERTUMBUHAN horizontal matrix and DETAIL RIWAYAT sheet accurately", () => {
  const restoreXlsx = withMockedXlsx();
  try {
    const schools = [{ id: "sch-1", name: "SDN Nusantara 01" }];
    const classRoom = { id: "cls-3b", name: "Kelas 3B" };
    const students = [
      {
        id: "std-1",
        classId: "cls-3b",
        name: "Muhammad Rizky Pratama Putra Panjang Sekali",
        studentNumber: "00105"
      },
      {
        id: "std-2",
        classId: "cls-3b",
        name: "Siti Aminah",
        studentNumber: "00208"
      }
    ];
    const growthRecords = [
      {
        id: "g-oct-1",
        studentId: "std-1",
        date: "2026-10-10",
        heightCm: "133",
        weightKg: "29.5",
        createdAt: "2026-10-10T07:00:00.000Z",
        updatedAt: "2026-10-10T07:00:00.000Z"
      },
      {
        id: "g-oct-2",
        studentId: "std-1",
        date: "2026-10-10",
        heightCm: "134.25",
        weightKg: "30.5",
        createdAt: "2026-10-10T07:10:00.000Z",
        updatedAt: "2026-10-10T09:00:00.000Z"
      },
      {
        id: "g-dec-1",
        studentId: "std-2",
        date: "2026-12-12",
        heightCm: "138.4",
        weightKg: "",
        createdAt: "2026-12-12T08:00:00.000Z",
        updatedAt: "2026-12-12T08:00:00.000Z"
      },
      {
        id: "g-other-class",
        studentId: "std-other",
        date: "2026-07-01",
        heightCm: "160",
        weightKg: "50",
        createdAt: "2026-07-01T08:00:00.000Z",
        updatedAt: "2026-07-01T08:00:00.000Z"
      }
    ];

    const recordsSnapshot = JSON.stringify(growthRecords);
    const wb = generateGrowthScreeningWorkbook({
      classRoom,
      students,
      growthRecords,
      schools
    });

    // Original GrowthRecords untouched
    assert.equal(JSON.stringify(growthRecords), recordsSnapshot);

    // Round-trip through real XLSX write + read
    const buffer = BASE_XLSX.write(wb, { type: "array", bookType: "xlsx" });
    const parsedWb = BASE_XLSX.read(new Uint8Array(buffer), { type: "array" });

    assert.deepEqual(parsedWb.SheetNames, [GROWTH_RECAP_SHEET_NAME, GROWTH_DETAIL_SHEET_NAME]);

    // --- Verify Sheet 1: REKAP PERTUMBUHAN ---
    const rawRecap = wb.Sheets[GROWTH_RECAP_SHEET_NAME];
    const wsRecap = parsedWb.Sheets[GROWTH_RECAP_SHEET_NAME];

    assert.equal(wsRecap.A1.v, GROWTH_REPORT_TITLE);
    assert.equal(wsRecap.A2.v, "Nama Sekolah");
    assert.equal(wsRecap.B2.v, "SDN Nusantara 01");
    assert.equal(wsRecap.A3.v, "Nama Kelas");
    assert.equal(wsRecap.B3.v, "Kelas 3B");
    assert.equal(wsRecap.A4.v, "Rentang Tanggal");
    assert.equal(wsRecap.B4.v, "10 Oktober 2026 - 12 Desember 2026");

    // Merges: title, 3 metadata rows, 3 vertical identity columns (A6:A7, B6:B7, C6:C7), 2 horizontal date headers (D6:E6, F6:G6)
    assert.ok(Array.isArray(rawRecap["!merges"]));
    assert.deepEqual(rawRecap["!merges"][0], { s: { r: 0, c: 0 }, e: { r: 0, c: 6 } });
    assert.ok(rawRecap["!merges"].some((m) => m.s.r === 5 && m.s.c === 0 && m.e.r === 6 && m.e.c === 0));
    assert.ok(rawRecap["!merges"].some((m) => m.s.r === 5 && m.s.c === 1 && m.e.r === 6 && m.e.c === 1));
    assert.ok(rawRecap["!merges"].some((m) => m.s.r === 5 && m.s.c === 2 && m.e.r === 6 && m.e.c === 2));
    assert.ok(rawRecap["!merges"].some((m) => m.s.r === 5 && m.s.c === 3 && m.e.r === 5 && m.e.c === 4));
    assert.ok(rawRecap["!merges"].some((m) => m.s.r === 5 && m.s.c === 5 && m.e.r === 5 && m.e.c === 6));

    // Header rows (Excel rows 6 and 7)
    assert.equal(wsRecap.A6.v, "No.");
    assert.equal(wsRecap.B6.v, "Nama Siswa");
    assert.equal(wsRecap.C6.v, "NIS");
    assert.equal(wsRecap.D6.v, "10 Oktober 2026");
    assert.equal(wsRecap.F6.v, "12 Desember 2026");
    assert.equal(wsRecap.D7.v, "TB (cm)");
    assert.equal(wsRecap.E7.v, "BB (kg)");
    assert.equal(wsRecap.F7.v, "TB (cm)");
    assert.equal(wsRecap.G7.v, "BB (kg)");

    // Data row 1 (Excel row 8): std-1 -> latest on 10 Okt (134.25 / 30.5), empty on 12 Des
    assert.equal(wsRecap.A8.t, "n");
    assert.equal(wsRecap.A8.v, 1);
    assert.equal(wsRecap.B8.v, "Muhammad Rizky Pratama Putra Panjang Sekali");
    assert.equal(wsRecap.C8.t, "s");
    assert.equal(wsRecap.C8.v, "00105");
    assert.equal(rawRecap.C8.z, "@");
    assert.equal(wsRecap.D8.t, "n");
    assert.equal(wsRecap.D8.v, 134.25);
    assert.equal(wsRecap.E8.t, "n");
    assert.equal(wsRecap.E8.v, 30.5);
    assert.equal(wsRecap.F8, undefined);
    assert.equal(wsRecap.G8, undefined);

    // Data row 2 (Excel row 9): std-2 -> empty on 10 Okt, 138.4 / empty on 12 Des
    assert.equal(wsRecap.B9.v, "Siti Aminah");
    assert.equal(wsRecap.C9.t, "s");
    assert.equal(wsRecap.C9.v, "00208");
    assert.equal(wsRecap.D9, undefined);
    assert.equal(wsRecap.E9, undefined);
    assert.equal(wsRecap.F9.t, "n");
    assert.equal(wsRecap.F9.v, 138.4);
    assert.equal(wsRecap.G9, undefined);

    // Column width ensures long student name is not truncated
    assert.ok(rawRecap["!cols"][1].wch >= students[0].name.length + 4);

    // --- Verify Sheet 2: DETAIL RIWAYAT ---
    const rawDetail = wb.Sheets[GROWTH_DETAIL_SHEET_NAME];
    const wsDetail = parsedWb.Sheets[GROWTH_DETAIL_SHEET_NAME];
    assert.deepEqual(
      [wsDetail.A1.v, wsDetail.B1.v, wsDetail.C1.v, wsDetail.D1.v, wsDetail.E1.v, wsDetail.F1.v],
      Array.from(GROWTH_DETAIL_HEADERS)
    );

    // Must contain all 3 class records (both 10 Okt records + 12 Des record), excluding other class
    assert.equal(wsDetail.A2.v, 1);
    assert.equal(wsDetail.B2.v, "Muhammad Rizky Pratama Putra Panjang Sekali");
    assert.equal(wsDetail.C2.t, "s");
    assert.equal(wsDetail.C2.v, "00105");
    assert.equal(rawDetail.C2.z, "@");
    assert.equal(wsDetail.D2.v, "10 Oktober 2026");
    assert.equal(wsDetail.E2.v, 133);
    assert.equal(wsDetail.F2.v, 29.5);

    assert.equal(wsDetail.A3.v, 2);
    assert.equal(wsDetail.D3.v, "10 Oktober 2026");
    assert.equal(wsDetail.E3.v, 134.25);
    assert.equal(wsDetail.F3.v, 30.5);

    assert.equal(wsDetail.A4.v, 3);
    assert.equal(wsDetail.B4.v, "Siti Aminah");
    assert.equal(wsDetail.D4.v, "12 Desember 2026");
    assert.equal(wsDetail.E4.v, 138.4);
    assert.equal(wsDetail.F4, undefined);
    assert.equal(wsDetail.A5, undefined);
  } finally {
    restoreXlsx();
  }
});

test("exportGrowthScreeningToExcel calls XLSX.writeFile with history filename and workbook", () => {
  const written = [];
  const restoreXlsx = withMockedXlsx({
    writeFile(wb, filename) {
      written.push({ wb, filename });
    }
  });

  try {
    const result = exportGrowthScreeningToExcel({
      classRoom: { id: "cls-3b", name: "3B" },
      students: [{ id: "s1", name: "Ani", studentNumber: "007" }],
      growthRecords: [{ id: "g1", studentId: "s1", date: "2026-09-01", heightCm: "128.5", weightKg: "26.2" }],
      schools: [{ id: "sch-1", name: "SDN 02" }]
    });

    assert.equal(result.success, true);
    assert.equal(result.filename, "Rekap_Riwayat_Pertumbuhan_Kelas_3B.xlsx");
    assert.equal(result.dateCount, 1);
    assert.equal(result.recordCount, 1);
    assert.equal(written.length, 1);
    assert.equal(written[0].filename, "Rekap_Riwayat_Pertumbuhan_Kelas_3B.xlsx");
    assert.deepEqual(written[0].wb.SheetNames, [GROWTH_RECAP_SHEET_NAME, GROWTH_DETAIL_SHEET_NAME]);
  } finally {
    restoreXlsx();
  }
});

test("renderClassGrowthScreening shows Unduh Riwayat Excel, ignores form date changes, warns on unsaved input, handles empty history, and surfaces errors", async () => {
  const initialState = {
    ...createInitialState(),
    schools: [{ id: "sch-1", name: "SDN Harapan Bangsa" }],
    classes: [{ id: "cls-3b", name: "Kelas 3B", grade: "3", status: "active" }],
    students: [
      { id: "std-1", classId: "cls-3b", name: "Dina Kartika", studentNumber: "0099", gender: "female" }
    ],
    growthRecords: [
      {
        id: "gr-hist-1",
        studentId: "std-1",
        date: "2026-10-15",
        heightCm: "131.5",
        weightKg: "27.8",
        createdAt: "2026-10-15T08:00:00.000Z",
        updatedAt: "2026-10-15T08:00:00.000Z"
      },
      {
        id: "gr-hist-2",
        studentId: "std-1",
        date: "2026-12-01",
        heightCm: "132.2",
        weightKg: "28.4",
        createdAt: "2026-12-01T08:00:00.000Z",
        updatedAt: "2026-12-01T08:00:00.000Z"
      }
    ]
  };
  installReportTestEnvironment(initialState);

  const written = [];
  let shouldThrowOnWrite = false;
  const restoreXlsx = withMockedXlsx({
    writeFile(wb, filename) {
      if (shouldThrowOnWrite) {
        throw new Error("Unduhan diblokir");
      }
      written.push({ wb, filename });
    }
  });

  try {
    const screenState = {
      ...initialState,
      uiState: { classes: { mode: "growth", selectedClassId: "cls-3b" } }
    };
    const screen = renderClassesScreen(screenState, {});

    const dateInput = screen.querySelector(".screening-date-input");
    assert.ok(dateInput, "Measurement date input must exist");
    // Changing or clearing form date must NOT block or filter history export
    dateInput.value = "";

    const exportBtn = screen.querySelector(".growth-export-btn");
    assert.ok(exportBtn, "Unduh Riwayat Excel button must exist in top controls");
    assert.match(exportBtn.textContent, /Unduh Riwayat Excel/);

    // 1. Exports all historical dates even when date input is empty or arbitrary
    await exportBtn.click();
    assert.equal(written.length, 1);
    assert.equal(written[0].filename, "Rekap_Riwayat_Pertumbuhan_Kelas_3B.xlsx");
    const recapWs = written[0].wb.Sheets[GROWTH_RECAP_SHEET_NAME];
    assert.equal(recapWs.D8.v, 131.5);
    assert.equal(recapWs.E8.v, 27.8);
    assert.equal(recapWs.F8.v, 132.2);
    assert.equal(recapWs.G8.v, 28.4);

    // 2. Unsaved input triggers confirmation modal explaining only saved history is exported
    const numInput = screen.querySelector(".screening-num-input");
    numInput.value = "135";
    const clickPromiseCancel = exportBtn.click();
    const cancelModal = document.body.querySelector(".confirm-dialog-backdrop");
    assert.ok(cancelModal, "Unsaved input confirmation modal must appear");
    assert.match(cancelModal.textContent, /hanya mengekspor seluruh riwayat pengukuran yang sudah tersimpan/i);
    const cancelBtn = cancelModal.querySelectorAll("button").find((b) => b.textContent === "Batal");
    await cancelBtn.click();
    await clickPromiseCancel;
    assert.equal(written.length, 1, "Cancelling confirmation must not trigger download");

    // 3. Confirming unsaved warning proceeds with export of saved data
    const clickPromiseProceed = exportBtn.click();
    const proceedBtn = document.body
      .querySelector(".confirm-dialog-backdrop")
      ?.querySelectorAll("button")
      .find((b) => b.textContent.includes("Tetap Unduh Riwayat"));
    assert.ok(proceedBtn, "Proceed button must appear");
    await proceedBtn.click();
    await clickPromiseProceed;
    assert.equal(written.length, 2);

    // 4. Failure displays clear error message modal
    numInput.value = "";
    shouldThrowOnWrite = true;
    await exportBtn.click();
    const errModal = document.body.querySelector(".confirm-dialog-backdrop");
    assert.ok(errModal, "Error modal must appear when export fails");
    assert.match(errModal.textContent, /Unduhan diblokir/);

    // 5. Empty history shows clear notification without calling writeFile
    shouldThrowOnWrite = false;
    const emptyHistoryState = {
      ...initialState,
      growthRecords: []
    };
    installReportTestEnvironment(emptyHistoryState);
    const emptyScreen = renderClassesScreen(
      { ...emptyHistoryState, uiState: { classes: { mode: "growth", selectedClassId: "cls-3b" } } },
      {}
    );
    await emptyScreen.querySelector(".growth-export-btn").click();
    assert.equal(written.length, 2, "Must not export file when no saved history exists");
    const emptyModal = document.body.querySelector(".confirm-dialog-backdrop");
    assert.ok(emptyModal, "Empty history notice modal must appear");
    assert.match(emptyModal.textContent, /Belum Ada Riwayat Pengukuran/);
  } finally {
    restoreXlsx();
  }
});
