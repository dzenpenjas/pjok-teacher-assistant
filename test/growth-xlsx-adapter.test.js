import test from "node:test";
import assert from "node:assert/strict";
import * as xlsxModule from "xlsx";
import { createInitialState } from "../src/data/schema.js";
import {
  GROWTH_SHEET_NAME,
  GROWTH_REPORT_TITLE,
  GROWTH_REPORT_HEADERS,
  pickLatestGrowthRecordForDate,
  buildGrowthScreeningRows,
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

test("generateGrowthExportFilename uses actual class and date without repeating 'Kelas'", () => {
  assert.equal(
    generateGrowthExportFilename({ name: "3B" }, "2026-12-11"),
    "Rekap_Pertumbuhan_Kelas_3B_2026-12-11.xlsx"
  );
  assert.equal(
    generateGrowthExportFilename({ name: "Kelas 3B" }, "2026-12-11"),
    "Rekap_Pertumbuhan_Kelas_3B_2026-12-11.xlsx"
  );
  assert.equal(
    generateGrowthExportFilename({ name: "Kelas Kelas 4A" }, "2026-09-01"),
    "Rekap_Pertumbuhan_Kelas_4A_2026-09-01.xlsx"
  );
});

test("pickLatestGrowthRecordForDate strictly filters by student and exact date and picks newest deterministically", () => {
  const records = [
    {
      id: "gr-other-date",
      studentId: "std-1",
      date: "2026-12-10",
      heightCm: "130",
      weightKg: "28",
      createdAt: "2026-12-10T08:00:00.000Z",
      updatedAt: "2026-12-10T08:00:00.000Z"
    },
    {
      id: "gr-same-day-older",
      studentId: "std-1",
      date: "2026-12-11",
      heightCm: "132.4",
      weightKg: "29.1",
      createdAt: "2026-12-11T07:00:00.000Z",
      updatedAt: "2026-12-11T07:00:00.000Z"
    },
    {
      id: "gr-same-day-newest",
      studentId: "std-1",
      date: "2026-12-11",
      heightCm: "133.25",
      weightKg: "29.75",
      createdAt: "2026-12-11T07:30:00.000Z",
      updatedAt: "2026-12-11T09:15:00.000Z"
    },
    {
      id: "gr-other-student",
      studentId: "std-2",
      date: "2026-12-11",
      heightCm: "140",
      weightKg: "35",
      createdAt: "2026-12-11T10:00:00.000Z",
      updatedAt: "2026-12-11T10:00:00.000Z"
    }
  ];

  // Deterministic newest on 2026-12-11
  const picked = pickLatestGrowthRecordForDate(records, "std-1", "2026-12-11");
  assert.equal(picked?.id, "gr-same-day-newest");

  // No fallback to 2026-12-10 or 2026-12-11 when querying unmeasured date
  assert.equal(pickLatestGrowthRecordForDate(records, "std-1", "2026-12-12"), null);
  assert.equal(pickLatestGrowthRecordForDate(records, "std-2", "2026-12-10"), null);

  // Historical date still accessible
  const historical = pickLatestGrowthRecordForDate(records, "std-1", "2026-12-10");
  assert.equal(historical?.id, "gr-other-date");
});

test("generateGrowthScreeningWorkbook builds valid formatted workbook preserving text NIS, numeric decimal TB/BB, empty unmeasured cells, and record immutability", () => {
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
      },
      {
        id: "std-3",
        classId: "cls-3b",
        name: "Budi Santoso",
        studentNumber: ""
      }
    ];
    const growthRecords = [
      {
        id: "g1",
        studentId: "std-1",
        date: "2026-12-11",
        heightCm: "134.5",
        weightKg: "31.25",
        createdAt: "2026-12-11T08:00:00.000Z",
        updatedAt: "2026-12-11T08:00:00.000Z"
      },
      {
        id: "g2-old-date",
        studentId: "std-2",
        date: "2026-12-01",
        heightCm: "130",
        weightKg: "28",
        createdAt: "2026-12-01T08:00:00.000Z",
        updatedAt: "2026-12-01T08:00:00.000Z"
      },
      {
        id: "g3-partial",
        studentId: "std-3",
        date: "2026-12-11",
        heightCm: "136",
        weightKg: "",
        createdAt: "2026-12-11T08:05:00.000Z",
        updatedAt: "2026-12-11T08:05:00.000Z"
      }
    ];

    const recordsSnapshot = JSON.stringify(growthRecords);
    const wb = generateGrowthScreeningWorkbook({
      classRoom,
      students,
      growthRecords,
      measureDate: "2026-12-11",
      schools
    });

    // GrowthRecords must never be mutated
    assert.equal(JSON.stringify(growthRecords), recordsSnapshot);

    // Round-trip through real XLSX write + read
    const buffer = BASE_XLSX.write(wb, { type: "array", bookType: "xlsx" });
    const parsedWb = BASE_XLSX.read(new Uint8Array(buffer), { type: "array" });

    assert.deepEqual(parsedWb.SheetNames, [GROWTH_SHEET_NAME]);
    const ws = parsedWb.Sheets[GROWTH_SHEET_NAME];
    const rawWs = wb.Sheets[GROWTH_SHEET_NAME];

    // Title & merged cells
    assert.equal(ws.A1.v, GROWTH_REPORT_TITLE);
    assert.ok(Array.isArray(rawWs["!merges"]));
    assert.deepEqual(rawWs["!merges"][0], { s: { r: 0, c: 0 }, e: { r: 0, c: 4 } });

    // Identity rows
    assert.equal(ws.A2.v, "Nama Sekolah");
    assert.equal(ws.B2.v, "SDN Nusantara 01");
    assert.equal(ws.A3.v, "Kelas");
    assert.equal(ws.B3.v, "Kelas 3B");
    assert.equal(ws.A4.v, "Tanggal Pengukuran");
    assert.equal(ws.B4.v, "Jumat, 11 Desember 2026");

    // Table headers (row 6 in Excel -> index 5)
    assert.deepEqual(
      [ws.A6.v, ws.B6.v, ws.C6.v, ws.D6.v, ws.E6.v],
      Array.from(GROWTH_REPORT_HEADERS)
    );

    // Row 7: std-1 (decimal numbers & leading-zero NIS as text)
    assert.equal(ws.A7.t, "n");
    assert.equal(ws.A7.v, 1);
    assert.equal(ws.B7.v, "Muhammad Rizky Pratama Putra Panjang Sekali");
    assert.equal(ws.C7.t, "s");
    assert.equal(ws.C7.v, "00105");
    assert.equal(rawWs.C7.z, "@");
    assert.equal(ws.D7.t, "n");
    assert.equal(ws.D7.v, 134.5);
    assert.equal(ws.E7.t, "n");
    assert.equal(ws.E7.v, 31.25);

    // Row 8: std-2 (unmeasured on 2026-12-11 -> no fallback to 2026-12-01, empty not 0)
    assert.equal(ws.B8.v, "Siti Aminah");
    assert.equal(ws.C8.t, "s");
    assert.equal(ws.C8.v, "00208");
    assert.equal(ws.D8, undefined);
    assert.equal(ws.E8, undefined);

    // Row 9: std-3 (only height measured, weight empty not 0)
    assert.equal(ws.B9.v, "Budi Santoso");
    assert.equal(ws.D9.t, "n");
    assert.equal(ws.D9.v, 136);
    assert.equal(ws.E9, undefined);

    // Proportional columns ensure longest student name is not truncated
    assert.ok(rawWs["!cols"][1].wch >= students[0].name.length + 4);
  } finally {
    restoreXlsx();
  }
});

test("buildGrowthScreeningRows handles mixed classes cleanly when filtered by class students", () => {
  const rows = buildGrowthScreeningRows({
    students: [{ id: "std-a1", classId: "cls-a", name: "Andi", studentNumber: "01" }],
    growthRecords: [
      { id: "g-b", studentId: "std-b1", date: "2026-12-11", heightCm: "150", weightKg: "40" }
    ],
    measureDate: "2026-12-11"
  });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].heightCm, null);
  assert.equal(rows[0].weightKg, null);
});

test("exportGrowthScreeningToExcel calls XLSX.writeFile with generated filename and workbook", () => {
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
      measureDate: "2026-09-01",
      schools: [{ id: "sch-1", name: "SDN 02" }]
    });

    assert.equal(result.success, true);
    assert.equal(result.filename, "Rekap_Pertumbuhan_Kelas_3B_2026-09-01.xlsx");
    assert.equal(written.length, 1);
    assert.equal(written[0].filename, "Rekap_Pertumbuhan_Kelas_3B_2026-09-01.xlsx");
    assert.deepEqual(written[0].wb.SheetNames, [GROWTH_SHEET_NAME]);
  } finally {
    restoreXlsx();
  }
});

test("renderClassGrowthScreening shows Unduh Excel button, warns on unsaved input, exports saved date, and surfaces errors", async () => {
  const initialState = {
    ...createInitialState(),
    schools: [{ id: "sch-1", name: "SDN Harapan Bangsa" }],
    classes: [{ id: "cls-3b", name: "Kelas 3B", grade: "3", status: "active" }],
    students: [
      { id: "std-1", classId: "cls-3b", name: "Dina Kartika", studentNumber: "0099", gender: "female" }
    ],
    growthRecords: [
      {
        id: "gr-hist",
        studentId: "std-1",
        date: "2026-10-15",
        heightCm: "131.5",
        weightKg: "27.8",
        createdAt: "2026-10-15T08:00:00.000Z",
        updatedAt: "2026-10-15T08:00:00.000Z"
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
    dateInput.value = "2026-10-15";

    const exportBtn = screen.querySelector(".growth-export-btn");
    assert.ok(exportBtn, "Unduh Excel button must exist in top controls");
    assert.match(exportBtn.textContent, /Unduh Excel/);

    // 1. Direct export when no unsaved inputs exist
    await exportBtn.click();
    assert.equal(written.length, 1);
    assert.equal(written[0].filename, "Rekap_Pertumbuhan_Kelas_3B_2026-10-15.xlsx");
    assert.equal(written[0].wb.Sheets[GROWTH_SHEET_NAME].D7.v, 131.5);
    assert.equal(written[0].wb.Sheets[GROWTH_SHEET_NAME].E7.v, 27.8);

    // 2. Unsaved input triggers confirmation modal before exporting; cancel aborts export
    const numInput = screen.querySelector(".screening-num-input");
    numInput.value = "135";
    const clickPromiseCancel = exportBtn.click();
    const cancelBtn = document.body
      .querySelector(".confirm-dialog-backdrop")
      ?.querySelectorAll("button")
      .find((b) => b.textContent === "Batal");
    assert.ok(cancelBtn, "Unsaved input confirmation modal must appear");
    await cancelBtn.click();
    await clickPromiseCancel;
    assert.equal(written.length, 1, "Cancelling confirmation must not trigger download");

    // 3. Confirming unsaved warning proceeds with export of saved data
    const clickPromiseProceed = exportBtn.click();
    const proceedBtn = document.body
      .querySelector(".confirm-dialog-backdrop")
      ?.querySelectorAll("button")
      .find((b) => b.textContent.includes("Tetap Unduh Excel"));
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
  } finally {
    restoreXlsx();
  }
});
