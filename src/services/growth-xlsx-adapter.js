import { getXLSX } from "./xlsx-runtime.js";
import { formatDateIndonesian } from "../utils/date-utils.js";

export { getXLSX };

export const GROWTH_RECAP_SHEET_NAME = "REKAP PERTUMBUHAN";
export const GROWTH_DETAIL_SHEET_NAME = "DETAIL RIWAYAT";
export const GROWTH_SHEET_NAME = GROWTH_RECAP_SHEET_NAME;
export const GROWTH_REPORT_TITLE = "REKAP RIWAYAT PENGUKURAN TINGGI DAN BERAT BADAN";
export const GROWTH_DETAIL_HEADERS = Object.freeze([
  "No.",
  "Nama Siswa",
  "NIS",
  "Tanggal Pengukuran",
  "TB (cm)",
  "BB (kg)"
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
 * Formats YYYY-MM-DD into concise Indonesian date (e.g. "10 Oktober 2026"),
 * reusing formatDateIndonesian from date-utils.
 */
export function formatGrowthDateIndonesian(dateStr) {
  const normalized = normalizeDateKey(dateStr);
  if (!normalized) return "-";
  const full = formatDateIndonesian(normalized);
  if (!full || full === "-") return "-";
  const commaIdx = full.indexOf(", ");
  return commaIdx !== -1 ? full.slice(commaIdx + 2) : full;
}

export function formatGrowthDateRangeIndonesian(dates = []) {
  if (!Array.isArray(dates) || dates.length === 0) return "-";
  const first = formatGrowthDateIndonesian(dates[0]);
  const last = formatGrowthDateIndonesian(dates[dates.length - 1]);
  if (dates.length === 1 || dates[0] === dates[dates.length - 1]) {
    return first;
  }
  return `${first} - ${last}`;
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
 * Filters saved GrowthRecords strictly to students belonging to the target class
 * and preserves chronological ascending order (oldest -> newest).
 * Never falls back to student profile heightCm/weightKg.
 */
export function collectClassGrowthHistory({ students = [], growthRecords = [] } = {}) {
  const studentList = Array.isArray(students) ? students : [];
  const recordsList = Array.isArray(growthRecords) ? growthRecords : [];

  const studentIndexById = new Map();
  const studentById = new Map();
  studentList.forEach((student, idx) => {
    const id = normalizeText(student?.id);
    if (!id || studentById.has(id)) return;
    studentById.set(id, student);
    studentIndexById.set(id, idx);
  });

  const classEntries = [];
  const dateSet = new Set();

  for (let i = 0; i < recordsList.length; i++) {
    const rec = recordsList[i];
    if (!rec || typeof rec !== "object") continue;
    const studentId = normalizeText(rec.studentId);
    if (!studentId || !studentById.has(studentId)) continue;
    const dateKey = normalizeDateKey(rec.date);
    if (!dateKey) continue;

    dateSet.add(dateKey);
    classEntries.push({
      record: rec,
      index: i,
      dateKey,
      studentId,
      studentIndex: studentIndexById.get(studentId)
    });
  }

  const dates = Array.from(dateSet).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const detailEntries = [...classEntries].sort((a, b) => {
    if (a.dateKey !== b.dateKey) {
      return a.dateKey < b.dateKey ? -1 : 1;
    }
    if (a.studentIndex !== b.studentIndex) {
      return a.studentIndex - b.studentIndex;
    }
    return compareRecordRecency(a, b);
  });

  const classRecords = classEntries.map((entry) => entry.record);

  const recapRows = studentList.map((student, idx) => {
    const rawNis = student?.studentNumber ?? student?.nis ?? "";
    const nis = rawNis !== undefined && rawNis !== null ? String(rawNis).trim() : "";

    const measurementsByDate = {};
    for (const dateKey of dates) {
      const latest = pickLatestGrowthRecordForDate(classRecords, student?.id, dateKey);
      measurementsByDate[dateKey] = {
        heightCm: latest ? parseGrowthMeasurementValue(latest.heightCm) : null,
        weightKg: latest ? parseGrowthMeasurementValue(latest.weightKg) : null,
        record: latest
      };
    }

    return {
      no: idx + 1,
      studentId: normalizeText(student?.id),
      name: normalizeText(student?.name) || "-",
      nis,
      measurementsByDate
    };
  });

  const detailRows = detailEntries.map((entry, idx) => {
    const student = studentById.get(entry.studentId);
    const rawNis = student?.studentNumber ?? student?.nis ?? "";
    const nis = rawNis !== undefined && rawNis !== null ? String(rawNis).trim() : "";

    return {
      no: idx + 1,
      studentId: entry.studentId,
      name: normalizeText(student?.name) || "-",
      nis,
      date: entry.dateKey,
      formattedDate: formatGrowthDateIndonesian(entry.dateKey),
      heightCm: parseGrowthMeasurementValue(entry.record.heightCm),
      weightKg: parseGrowthMeasurementValue(entry.record.weightKg),
      record: entry.record
    };
  });

  return {
    dates,
    recapRows,
    detailRows,
    totalRecords: detailRows.length
  };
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

export function generateGrowthExportFilename(classRoom = null) {
  const classLabel = formatGrowthClassLabel(classRoom);
  const cleanClass = classLabel
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "Kelas";
  return `Rekap_Riwayat_Pertumbuhan_${cleanClass}.xlsx`;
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

function buildRecapWorksheet(XLSX, { schoolName, classLabel, dates, recapRows }) {
  const totalCols = 3 + dates.length * 2;
  const lastColIdx = Math.max(2, totalCols - 1);
  const dateRangeText = formatGrowthDateRangeIndonesian(dates);

  const makeRow = (fill = "") => new Array(lastColIdx + 1).fill(fill);

  const titleRow = makeRow("");
  titleRow[0] = GROWTH_REPORT_TITLE;

  const schoolRow = makeRow("");
  schoolRow[0] = "Nama Sekolah";
  schoolRow[1] = schoolName;

  const classRow = makeRow("");
  classRow[0] = "Nama Kelas";
  classRow[1] = classLabel;

  const rangeRow = makeRow("");
  rangeRow[0] = "Rentang Tanggal";
  rangeRow[1] = dateRangeText;

  const headerTopRow = makeRow("");
  headerTopRow[0] = "No.";
  headerTopRow[1] = "Nama Siswa";
  headerTopRow[2] = "NIS";

  const headerSubRow = makeRow("");

  dates.forEach((dateKey, dIdx) => {
    const colStart = 3 + dIdx * 2;
    headerTopRow[colStart] = formatGrowthDateIndonesian(dateKey);
    headerSubRow[colStart] = "TB (cm)";
    headerSubRow[colStart + 1] = "BB (kg)";
  });

  const sheetData = [
    titleRow,
    schoolRow,
    classRow,
    rangeRow,
    [],
    headerTopRow,
    headerSubRow
  ];

  recapRows.forEach((row) => {
    const dataRow = makeRow(null);
    dataRow[0] = row.no;
    dataRow[1] = row.name;
    dataRow[2] = row.nis;
    dates.forEach((dateKey, dIdx) => {
      const colStart = 3 + dIdx * 2;
      const m = row.measurementsByDate[dateKey];
      dataRow[colStart] = m ? m.heightCm : null;
      dataRow[colStart + 1] = m ? m.weightKg : null;
    });
    sheetData.push(dataRow);
  });

  const ws = XLSX.utils.aoa_to_sheet(sheetData);

  const merges = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: lastColIdx } },
    { s: { r: 1, c: 1 }, e: { r: 1, c: lastColIdx } },
    { s: { r: 2, c: 1 }, e: { r: 2, c: lastColIdx } },
    { s: { r: 3, c: 1 }, e: { r: 3, c: lastColIdx } },
    { s: { r: 5, c: 0 }, e: { r: 6, c: 0 } },
    { s: { r: 5, c: 1 }, e: { r: 6, c: 1 } },
    { s: { r: 5, c: 2 }, e: { r: 6, c: 2 } }
  ];

  dates.forEach((_, dIdx) => {
    const colStart = 3 + dIdx * 2;
    merges.push({ s: { r: 5, c: colStart }, e: { r: 5, c: colStart + 1 } });
  });

  ws["!merges"] = merges;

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

  for (let r = 5; r <= 6; r++) {
    for (let c = 0; c <= lastColIdx; c++) {
      const ref = XLSX.utils.encode_cell({ r, c });
      if (!ws[ref]) {
        ws[ref] = { t: "s", v: "", s: STYLE_TABLE_HEADER };
      } else {
        ws[ref].t = "s";
        ws[ref].s = STYLE_TABLE_HEADER;
      }
    }
  }

  const dataStartRow = 7;
  recapRows.forEach((row, idx) => {
    const r = dataStartRow + idx;

    ws[XLSX.utils.encode_cell({ r, c: 0 })] = { t: "n", v: row.no, s: STYLE_CELL_CENTER };
    ws[XLSX.utils.encode_cell({ r, c: 1 })] = { t: "s", v: row.name, s: STYLE_CELL_LEFT };
    ws[XLSX.utils.encode_cell({ r, c: 2 })] = { t: "s", v: row.nis, z: "@", s: STYLE_CELL_LEFT };

    dates.forEach((dateKey, dIdx) => {
      const colStart = 3 + dIdx * 2;
      const m = row.measurementsByDate[dateKey];
      const hVal = m ? m.heightCm : null;
      const wVal = m ? m.weightKg : null;

      ws[XLSX.utils.encode_cell({ r, c: colStart })] = hVal !== null
        ? { t: "n", v: hVal, s: STYLE_CELL_NUMBER }
        : { t: "z", s: STYLE_CELL_NUMBER };

      ws[XLSX.utils.encode_cell({ r, c: colStart + 1 })] = wVal !== null
        ? { t: "n", v: wVal, s: STYLE_CELL_NUMBER }
        : { t: "z", s: STYLE_CELL_NUMBER };
    });
  });

  const maxNameLen = recapRows.reduce((max, row) => Math.max(max, row.name.length), 0);
  const maxNisLen = recapRows.reduce((max, row) => Math.max(max, row.nis.length), 0);

  const cols = [
    { wch: 18 }, // Accommodates identity labels ("Rentang Tanggal") and "No."
    { wch: Math.max(28, maxNameLen + 4) },
    { wch: Math.max(16, maxNisLen + 4) }
  ];
  dates.forEach(() => {
    cols.push({ wch: 13 }, { wch: 13 });
  });
  ws["!cols"] = cols;

  ws["!rows"] = [
    { hpt: 26 },
    { hpt: 20 },
    { hpt: 20 },
    { hpt: 20 },
    { hpt: 10 },
    { hpt: 22 },
    { hpt: 22 }
  ];

  return ws;
}

function buildDetailWorksheet(XLSX, { detailRows }) {
  const sheetData = [[...GROWTH_DETAIL_HEADERS]];

  detailRows.forEach((row) => {
    sheetData.push([
      row.no,
      row.name,
      row.nis,
      row.formattedDate,
      row.heightCm,
      row.weightKg
    ]);
  });

  const ws = XLSX.utils.aoa_to_sheet(sheetData);

  for (let c = 0; c < GROWTH_DETAIL_HEADERS.length; c++) {
    const ref = XLSX.utils.encode_cell({ r: 0, c });
    if (ws[ref]) {
      ws[ref].t = "s";
      ws[ref].s = STYLE_TABLE_HEADER;
    }
  }

  detailRows.forEach((row, idx) => {
    const r = idx + 1;

    ws[XLSX.utils.encode_cell({ r, c: 0 })] = { t: "n", v: row.no, s: STYLE_CELL_CENTER };
    ws[XLSX.utils.encode_cell({ r, c: 1 })] = { t: "s", v: row.name, s: STYLE_CELL_LEFT };
    ws[XLSX.utils.encode_cell({ r, c: 2 })] = { t: "s", v: row.nis, z: "@", s: STYLE_CELL_LEFT };
    ws[XLSX.utils.encode_cell({ r, c: 3 })] = { t: "s", v: row.formattedDate, s: STYLE_CELL_LEFT };
    ws[XLSX.utils.encode_cell({ r, c: 4 })] = row.heightCm !== null
      ? { t: "n", v: row.heightCm, s: STYLE_CELL_NUMBER }
      : { t: "z", s: STYLE_CELL_NUMBER };
    ws[XLSX.utils.encode_cell({ r, c: 5 })] = row.weightKg !== null
      ? { t: "n", v: row.weightKg, s: STYLE_CELL_NUMBER }
      : { t: "z", s: STYLE_CELL_NUMBER };
  });

  const maxNameLen = detailRows.reduce((max, row) => Math.max(max, row.name.length), 0);
  const maxNisLen = detailRows.reduce((max, row) => Math.max(max, row.nis.length), 0);
  const maxDateLen = detailRows.reduce((max, row) => Math.max(max, row.formattedDate.length), 0);

  ws["!cols"] = [
    { wch: 6 },
    { wch: Math.max(28, maxNameLen + 4) },
    { wch: Math.max(16, maxNisLen + 4) },
    { wch: Math.max(20, maxDateLen + 4) },
    { wch: 14 },
    { wch: 14 }
  ];

  ws["!rows"] = [{ hpt: 24 }];

  return ws;
}

/**
 * Generates an XLSX workbook containing ALL measurement history for a class:
 * 1. REKAP PERTUMBUHAN (horizontal matrix by student x chronological date)
 * 2. DETAIL RIWAYAT (every individual GrowthRecord chronologically)
 */
export function generateGrowthScreeningWorkbook({
  classRoom = null,
  students = [],
  growthRecords = [],
  schools = [],
  school = null
} = {}) {
  const XLSX = getXLSX();
  const schoolName = resolveGrowthSchoolName(schools, classRoom, school);
  const classLabel = formatGrowthClassLabel(classRoom);
  const history = collectClassGrowthHistory({ students, growthRecords });

  const wsRecap = buildRecapWorksheet(XLSX, {
    schoolName,
    classLabel,
    dates: history.dates,
    recapRows: history.recapRows
  });

  const wsDetail = buildDetailWorksheet(XLSX, {
    detailRows: history.detailRows
  });

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, wsRecap, GROWTH_RECAP_SHEET_NAME);
  XLSX.utils.book_append_sheet(wb, wsDetail, GROWTH_DETAIL_SHEET_NAME);
  return wb;
}

/**
 * Generates and triggers download of the class growth measurement history Excel workbook.
 */
export function exportGrowthScreeningToExcel({
  classRoom = null,
  students = [],
  growthRecords = [],
  schools = [],
  school = null,
  filename = null
} = {}) {
  const XLSX = getXLSX();
  const history = collectClassGrowthHistory({ students, growthRecords });
  const wb = generateGrowthScreeningWorkbook({
    classRoom,
    students,
    growthRecords,
    schools,
    school
  });

  const finalFilename = filename || generateGrowthExportFilename(classRoom);
  XLSX.writeFile(wb, finalFilename);

  return {
    success: true,
    filename: finalFilename,
    rowCount: history.recapRows.length,
    dateCount: history.dates.length,
    recordCount: history.totalRecords,
    workbook: wb
  };
}
