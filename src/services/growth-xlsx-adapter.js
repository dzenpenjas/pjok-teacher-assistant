import { getXLSX } from "./xlsx-runtime.js";
import { formatDateIndonesian, localDate } from "../utils/date-utils.js";

export { getXLSX };

export const GROWTH_SHEET_NAME = "Pengukuran TB BB";
export const GROWTH_REPORT_TITLE = "REKAP PENGUKURAN TINGGI DAN BERAT BADAN";
export const GROWTH_REPORT_HEADERS = Object.freeze([
  "No.",
  "Nama Siswa",
  "NIS",
  "Tinggi Badan (cm)",
  "Berat Badan (kg)"
]);

function normalizeText(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

function normalizeDateKey(dateValue) {
  const raw = normalizeText(dateValue);
  if (!raw) return "";
  return raw.length >= 10 && /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : raw;
}

function parseTimestamp(value) {
  if (!value) return NaN;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : NaN;
}

function compareRecordRecency(a, b) {
  const aUpdatedMs = parseTimestamp(a.record.updatedAt);
  const bUpdatedMs = parseTimestamp(b.record.updatedAt);
  if (Number.isFinite(aUpdatedMs) && Number.isFinite(bUpdatedMs) && aUpdatedMs !== bUpdatedMs) {
    return aUpdatedMs - bUpdatedMs;
  }
  if (Number.isFinite(aUpdatedMs) !== Number.isFinite(bUpdatedMs)) {
    return Number.isFinite(aUpdatedMs) ? 1 : -1;
  }

  const aUpdatedStr = normalizeText(a.record.updatedAt);
  const bUpdatedStr = normalizeText(b.record.updatedAt);
  if (aUpdatedStr !== bUpdatedStr) {
    return aUpdatedStr > bUpdatedStr ? 1 : -1;
  }

  const aCreatedMs = parseTimestamp(a.record.createdAt);
  const bCreatedMs = parseTimestamp(b.record.createdAt);
  if (Number.isFinite(aCreatedMs) && Number.isFinite(bCreatedMs) && aCreatedMs !== bCreatedMs) {
    return aCreatedMs - bCreatedMs;
  }
  if (Number.isFinite(aCreatedMs) !== Number.isFinite(bCreatedMs)) {
    return Number.isFinite(aCreatedMs) ? 1 : -1;
  }

  const aCreatedStr = normalizeText(a.record.createdAt);
  const bCreatedStr = normalizeText(b.record.createdAt);
  if (aCreatedStr !== bCreatedStr) {
    return aCreatedStr > bCreatedStr ? 1 : -1;
  }

  if (a.index !== b.index) {
    return a.index - b.index;
  }

  const aId = normalizeText(a.record.id);
  const bId = normalizeText(b.record.id);
  if (aId === bId) return 0;
  return aId > bId ? 1 : -1;
}

/**
 * Selects the newest saved GrowthRecord for a given student and exact date.
 * Never falls back to measurements from other dates.
 */
export function pickLatestGrowthRecordForDate(growthRecords = [], studentId, measureDate) {
  const targetStudentId = normalizeText(studentId);
  const targetDate = normalizeDateKey(measureDate);
  if (!targetStudentId || !targetDate || !Array.isArray(growthRecords)) {
    return null;
  }

  const candidates = [];
  for (let i = 0; i < growthRecords.length; i++) {
    const rec = growthRecords[i];
    if (!rec || typeof rec !== "object") continue;
    if (normalizeText(rec.studentId) !== targetStudentId) continue;
    if (normalizeDateKey(rec.date) !== targetDate) continue;
    candidates.push({ record: rec, index: i });
  }

  if (candidates.length === 0) return null;
  candidates.sort(compareRecordRecency);
  return candidates[candidates.length - 1].record;
}

/**
 * Parses a measurement field into a finite positive number (preserving decimals),
 * returning null for empty or invalid values so empty cells never become zero.
 */
export function parseGrowthMeasurementValue(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  const str = String(raw).trim();
  if (!str) return null;
  const num = Number(str);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num;
}

/**
 * Builds deterministic export rows for all students in a class on a specific date.
 * Unmeasured students remain included with null TB/BB values.
 */
export function buildGrowthScreeningRows({ students = [], growthRecords = [], measureDate = "" } = {}) {
  const targetDate = normalizeDateKey(measureDate);
  const list = Array.isArray(students) ? students : [];

  return list.map((student, idx) => {
    const record = targetDate
      ? pickLatestGrowthRecordForDate(growthRecords, student?.id, targetDate)
      : null;

    const rawNis = student?.studentNumber ?? student?.nis ?? "";
    const nis = rawNis !== undefined && rawNis !== null ? String(rawNis).trim() : "";

    return {
      no: idx + 1,
      studentId: normalizeText(student?.id),
      name: normalizeText(student?.name) || "-",
      nis,
      heightCm: record ? parseGrowthMeasurementValue(record.heightCm) : null,
      weightKg: record ? parseGrowthMeasurementValue(record.weightKg) : null,
      record
    };
  });
}

export function resolveGrowthSchoolName(schools = [], classRoom = null, explicitSchool = null) {
  if (explicitSchool && normalizeText(explicitSchool.name)) {
    return normalizeText(explicitSchool.name);
  }
  const list = Array.isArray(schools) ? schools : [];
  if (classRoom?.schoolId) {
    const matched = list.find((s) => s && s.id === classRoom.schoolId);
    if (matched && normalizeText(matched.name)) {
      return normalizeText(matched.name);
    }
  }
  const primary = list.find((s) => s && normalizeText(s.name));
  return primary ? normalizeText(primary.name) : "-";
}

export function formatGrowthClassLabel(classRoom = null) {
  const raw = normalizeText(typeof classRoom === "string" ? classRoom : classRoom?.name);
  if (!raw) return "Kelas";
  const withoutRepeatedPrefix = raw.replace(/^(?:kelas[\s_-]*)+/i, "").trim();
  return withoutRepeatedPrefix ? `Kelas ${withoutRepeatedPrefix}` : "Kelas";
}

export function generateGrowthExportFilename(classRoom = null, measureDate = "") {
  const targetDate = normalizeDateKey(measureDate) || localDate();
  const classLabel = formatGrowthClassLabel(classRoom);
  const cleanClass = classLabel
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "Kelas";
  const cleanDate = targetDate.replace(/[^0-9-]/g, "") || localDate();
  return `Rekap_Pertumbuhan_${cleanClass}_${cleanDate}.xlsx`;
}

const THIN_BORDER = Object.freeze({
  top: { style: "thin", color: { rgb: "94A3B8" } },
  bottom: { style: "thin", color: { rgb: "94A3B8" } },
  left: { style: "thin", color: { rgb: "94A3B8" } },
  right: { style: "thin", color: { rgb: "94A3B8" } }
});

const STYLE_TITLE = Object.freeze({
  font: { bold: true, sz: 14, color: { rgb: "0F172A" } },
  alignment: { horizontal: "center", vertical: "center" }
});

const STYLE_META_LABEL = Object.freeze({
  font: { bold: true, sz: 11, color: { rgb: "1E293B" } },
  alignment: { horizontal: "left", vertical: "center" }
});

const STYLE_META_VALUE = Object.freeze({
  font: { sz: 11, color: { rgb: "0F172A" } },
  alignment: { horizontal: "left", vertical: "center", wrapText: true }
});

const STYLE_TABLE_HEADER = Object.freeze({
  font: { bold: true, sz: 11, color: { rgb: "0F172A" } },
  fill: { fgColor: { rgb: "E2E8F0" } },
  border: THIN_BORDER,
  alignment: { horizontal: "center", vertical: "center", wrapText: true }
});

const STYLE_CELL_CENTER = Object.freeze({
  border: THIN_BORDER,
  alignment: { horizontal: "center", vertical: "center" }
});

const STYLE_CELL_LEFT = Object.freeze({
  border: THIN_BORDER,
  alignment: { horizontal: "left", vertical: "center", wrapText: false }
});

const STYLE_CELL_NUMBER = Object.freeze({
  border: THIN_BORDER,
  alignment: { horizontal: "right", vertical: "center" }
});

/**
 * Generates an XLSX workbook for class growth screening measurements.
 */
export function generateGrowthScreeningWorkbook({
  classRoom = null,
  students = [],
  growthRecords = [],
  measureDate = "",
  schools = [],
  school = null
} = {}) {
  const XLSX = getXLSX();
  const targetDate = normalizeDateKey(measureDate) || localDate();
  const schoolName = resolveGrowthSchoolName(schools, classRoom, school);
  const classLabel = formatGrowthClassLabel(classRoom);
  const formattedDate = formatDateIndonesian(targetDate);

  const rows = buildGrowthScreeningRows({
    students,
    growthRecords,
    measureDate: targetDate
  });

  const sheetData = [
    [GROWTH_REPORT_TITLE, "", "", "", ""],
    ["Nama Sekolah", schoolName, "", "", ""],
    ["Kelas", classLabel, "", "", ""],
    ["Tanggal Pengukuran", formattedDate, "", "", ""],
    [],
    [...GROWTH_REPORT_HEADERS]
  ];

  rows.forEach((row) => {
    sheetData.push([
      row.no,
      row.name,
      row.nis,
      row.heightCm,
      row.weightKg
    ]);
  });

  const ws = XLSX.utils.aoa_to_sheet(sheetData);

  // Explicit merges for title and identity values
  ws["!merges"] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: 4 } },
    { s: { r: 1, c: 1 }, e: { r: 1, c: 4 } },
    { s: { r: 2, c: 1 }, e: { r: 2, c: 4 } },
    { s: { r: 3, c: 1 }, e: { r: 3, c: 4 } }
  ];

  // Style title & metadata rows
  const titleRef = XLSX.utils.encode_cell({ r: 0, c: 0 });
  if (ws[titleRef]) {
    ws[titleRef].t = "s";
    ws[titleRef].s = STYLE_TITLE;
  }

  for (let r = 1; r <= 3; r++) {
    const labelRef = XLSX.utils.encode_cell({ r, c: 0 });
    const valueRef = XLSX.utils.encode_cell({ r, c: 1 });
    if (ws[labelRef]) {
      ws[labelRef].t = "s";
      ws[labelRef].s = STYLE_META_LABEL;
    }
    if (ws[valueRef]) {
      ws[valueRef].t = "s";
      ws[valueRef].s = STYLE_META_VALUE;
    }
  }

  // Style table header row (row index 5)
  const headerRowIdx = 5;
  for (let c = 0; c < GROWTH_REPORT_HEADERS.length; c++) {
    const ref = XLSX.utils.encode_cell({ r: headerRowIdx, c });
    if (ws[ref]) {
      ws[ref].t = "s";
      ws[ref].s = STYLE_TABLE_HEADER;
    }
  }

  // Enforce strict Excel types, NIS text preservation, empty blank cells, and borders
  rows.forEach((row, idx) => {
    const r = headerRowIdx + 1 + idx;

    const noRef = XLSX.utils.encode_cell({ r, c: 0 });
    ws[noRef] = { t: "n", v: row.no, s: STYLE_CELL_CENTER };

    const nameRef = XLSX.utils.encode_cell({ r, c: 1 });
    ws[nameRef] = { t: "s", v: row.name, s: STYLE_CELL_LEFT };

    const nisRef = XLSX.utils.encode_cell({ r, c: 2 });
    ws[nisRef] = { t: "s", v: row.nis, z: "@", s: STYLE_CELL_LEFT };

    const heightRef = XLSX.utils.encode_cell({ r, c: 3 });
    ws[heightRef] = row.heightCm !== null
      ? { t: "n", v: row.heightCm, s: STYLE_CELL_NUMBER }
      : { t: "z", s: STYLE_CELL_NUMBER };

    const weightRef = XLSX.utils.encode_cell({ r, c: 4 });
    ws[weightRef] = row.weightKg !== null
      ? { t: "n", v: row.weightKg, s: STYLE_CELL_NUMBER }
      : { t: "z", s: STYLE_CELL_NUMBER };
  });

  const maxNameLen = rows.reduce((max, row) => Math.max(max, row.name.length), 0);
  const maxNisLen = rows.reduce((max, row) => Math.max(max, row.nis.length), 0);

  ws["!cols"] = [
    { wch: 20 }, // Accommodates "Tanggal Pengukuran" label cleanly without clipping No.
    { wch: Math.max(28, maxNameLen + 4) },
    { wch: Math.max(16, maxNisLen + 4) },
    { wch: 20 },
    { wch: 20 }
  ];

  ws["!rows"] = [
    { hpt: 26 },
    { hpt: 20 },
    { hpt: 20 },
    { hpt: 20 },
    { hpt: 10 },
    { hpt: 24 }
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, GROWTH_SHEET_NAME);
  return wb;
}

/**
 * Generates and triggers download of the class growth screening Excel workbook.
 */
export function exportGrowthScreeningToExcel({
  classRoom = null,
  students = [],
  growthRecords = [],
  measureDate = "",
  schools = [],
  school = null,
  filename = null
} = {}) {
  const XLSX = getXLSX();
  const targetDate = normalizeDateKey(measureDate) || localDate();
  const wb = generateGrowthScreeningWorkbook({
    classRoom,
    students,
    growthRecords,
    measureDate: targetDate,
    schools,
    school
  });

  const finalFilename = filename || generateGrowthExportFilename(classRoom, targetDate);
  XLSX.writeFile(wb, finalFilename);

  const rows = buildGrowthScreeningRows({
    students,
    growthRecords,
    measureDate: targetDate
  });
  const measuredCount = rows.filter((r) => r.heightCm !== null || r.weightKg !== null).length;

  return {
    success: true,
    filename: finalFilename,
    rowCount: rows.length,
    measuredCount,
    workbook: wb
  };
}
