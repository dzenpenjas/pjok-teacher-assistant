# PJOK Teacher Assistant — Academic Lifecycle & Report Architecture Standard V1 (S06 Final Correction)

## 1. Objective & Scope

Standar ini menetapkan arsitektur dan spesifikasi teknis definitif untuk pengelolaan siklus hidup akademik dan pelaporan longitudinal (Kelas 1–6) pada PJOK Teacher Assistant. 

- **Repository Hygiene**: Berkas `bun.lock` dijaga agar tetap identik dengan baseline referensi tanpa menghapus dependensi pengujian yang diperlukan (`fake-indexeddb`).
- **Zero Source Code Mutation**: Tahap ini murni penetapan standar dokumentasi arsitektural; tidak ada perubahan pada kode sumber aplikasi, skema database SQL, atau Service Worker yang diimplementasikan.

---

## 2. Definitive Data Contracts

### A. `studentClassMemberships` (Riwayat Keanggotaan Kelas)
Setiap episode keanggotaan kelas siswa diidentifikasi menggunakan **ID unik mandiri** (`scm-[uuid]`), bukan menggunakan ID gabungan komposit.
- `id` (String, Required): ID unik unik mandiri per episode (contoh: `scm-a1b2c3d4`).
- `studentId` (String, Required): Referensi ke siswa (`students.id`).
- `classId` (String, Required): Referensi ke kelas (`classes.id`).
- `academicYearId` (String, Required): Referensi tahun ajaran.
- `semesterId` (String, Required): Referensi semester.
- `status` (String, Required): Enum (`active`, `promoted`, `retained`, `transferred`, `graduated`).
- `joinedAt` (String, ISO8601): Waktu mulai bergabung.
- `leftAt` (String, ISO8601 | null): Waktu selesai/pindah kelas.

*Inkuiri Invariant*:
1. Maksimal terdapat **satu keanggotaan aktif** (`status: active` dan `leftAt: null`) per siswa dalam satu konteks semester/tahun ajaran yang relevan.
2. Riwayat semester dan perpindahan kelas masa lalu wajib dipertahankan secara utuh (*append-only history*).

### B. Report Identity & Revision Contracts
- `reportSeriesId` (String, Required): Identifikasi kelompok penerbitan laporan (contoh: PTS Gasal, STS Gasal, PAS).
- `reportId` (String, Required): Identifikasi unik dokumen laporan individual siswa.
- `revisionId` (String, Required): Identifikasi unik per revisi draf (`rev-[uuid]`).
- `revision` (Number, Required): Nomor versi inkremental (`1`, `2`, dst.).
- **Published Revision Immutable**: Laporan yang telah diterbitkan (`status: published`) bersifat permanen (*immutable*); penyuntingan pascapenerbitan wajib menghasilkan revisi baru (`revision + 1`) tanpa menimpa snapshot terbit sebelumnya.
- **Idempotensi Bisnis**: Idempotensi tingkat bisnis (mencegah duplikasi pembuatan rapor untuk siswa yang sama pada seri laporan tertentu) dipisahkan secara tegas dari `operationId` Persistent Outbox sinkronisasi (S02).

---

## 3. Storage Compatibility & Supabase Architecture

- **APP_SCHEMA_VERSION**: Transisi dari schema version 8 menuju 9 dilakukan secara aditif.
- **Supabase Architecture (`pjok_records`)**: Memanfaatkan tabel universal `pjok_records` dengan payload berbasis `JSONB` yang sudah ada (S04-S05). Penambahan field baru pada dokumen laporan **tidak otomatis memerlukan kolom SQL baru** selama disimpan di dalam struktur JSONB.
- **Koleksi Baru**: Penambahan koleksi seperti `studentClassMemberships` memerlukan pembaruan pada whitelist tabel Supabase dan aturan validasi kontrak sinkronisasi.
- **Minimum Supported Client Version**: Mekanisme versi minimum klien (`minSupportedClientVersion` yang divalidasi pada metadata workspace state dan bootstrap otentikasi S03) diterapkan untuk menolak klien lawas agar tidak menulis payload atau skema yang tidak kompatibel ke dalam penyimpanan maupun outbox sinkronisasi.

---

## 4. Academic Lifecycle Mechanics

- **Preview Kenaikan Kelas**: Pratinjau interaktif menampilkan status usulan (`Promoted`, `Retained`, `Graduated`) sebelum transaksi diterapkan.
- **Mutasi & Kelulusan**: Perpindahan rombel, tinggal kelas, maupun kelulusan dicatat dengan menutup `leftAt` pada episode aktif dan membuka record `studentClassMemberships` baru.
- **Perlindungan Riwayat**: Operasi destruktif seperti *cascade delete* pada `StudentRepository` atau `ClassRepository` dilarang keras untuk mutasi akademik normal; penghapusan data menggunakan prinsip arsip atau *tombstone* guna melindungi rekam jejak historis siswa.

---

## 5. Report Archive, Draft, Publish & Revision

- **Lifecycle**: Draft (`status: draft`) → Diterbitkan (`status: published`) → Revisi / Arsip (`status: archived`).
- **Integritas Historis**: Perubahan profil siswa di masa depan, penyesuaian rubrik penilaian, pergantian identitas sekolah, atau perubahan periode aktif **tidak boleh mengubah** isi narasi maupun skor dari laporan historis yang sudah diterbitkan.
- **Sumber Kebenaran Dokumen**: Ekspor Excel (`src/services/report-score-xlsx-adapter.js`) dan PDF (`src/ui/final-report-page-builder.js`) membaca persis dari snapshot data tervalidasi yang melekat pada record laporan terbit.

---

## 6. Longitudinal Comparison & Score Isolation

- **Identitas Kompetensi**: Butir soal dan asesmen dihubungkan dengan takonomi materi dan indikator yang stabil.
- **Kesetaraan Rubrik**: Diklasifikasikan menjadi `COMPARABLE`, `RELATED`, `NOT_COMPARABLE`, atau `INSUFFICIENT_EVIDENCE`.
- **Isolasi Nilai Utama**: Asesmen pembanding (`comparisonAssessmentIds`) murni digunakan sebagai konteks naratif perkembangan longitudinal di dalam `comparisonSnapshot` dan **dilarang keras** memengaruhi kalkulasi nilai rapor utama (*primary evidence*).

---

## 7. AI Engine Technology Correction

- **Teknologi AI**: Aplikasi berinteraksi dengan **Gemini REST API melalui `fetch`** (didukung oleh wrapper `executeGeminiWithRetry` pada `src/services/report-ai-service.js` dan `src/services/rubric-ai-service.js`), bukan menggunakan pustaka wrapper legacy pihak ketiga.
- **Ketahanan (Resilience)**: Mempertahankan sistem *retry*, *fallback*, *circuit breaker*, *request pacing*, serta aturan privasi ketat (penghilangan PII/identitas pribadi siswa sebelum dikirim ke endpoint Gemini).

---

## 8. Implementation Roadmap (S06A.1 — S06D)

Setiap tahap memuat bukti source, scope, file terdampak, kontrak data, strategi migrasi, dan kriteria freeze gate:

### S06A.1 — Historical Data Protection
- **Scope & Dependency**: Perlindungan operasi destruktif pada repositori core.
- **File Terdampak & Fungsi**: `src/repositories/student-repository.js`, `src/repositories/class-repository.js` (`delete`, `deleteCascade`).
- **Strategi Migrasi**: Menerapkan guard pelindung dan *soft delete/tombstone*.
- **Acceptance & Freeze Gate**: Seluruh test unit repositori (`storage-s01-foundation.test.js`, `storage-s02-indexeddb.test.js`) lulus 100%.

### S06A.2 — Academic Lifecycle
- **Scope & Dependency**: Keanggotaan kelas longitudinal.
- **File Terdampak & Fungsi**: `src/data/schema.js`, `src/repositories/student-repository.js` (`promoteClassBatch`).
- **Kontrak Data**: `studentClassMemberships` dengan ID unik mandiri.
- **Acceptance & Freeze Gate**: Riwayat kelas 1-6 siswa terpelihara tanpa mengubah `studentId`.

### S06B.1 — Multiple Report Identity
- **Scope & Dependency**: Isolasi penerbitan laporan berganda (PTS, STS, PAS).
- **File Terdampak & Fungsi**: `src/repositories/student-report-repository.js`, `src/ui/classes-screen.js` (`runBatchReportGeneration`).
- **Kontrak Data**: `reportSeriesId`, `reportId`, `revisionId`.
- **Acceptance & Freeze Gate**: Pembuatan PTS dan STS dalam semester yang sama tidak saling menimpa.

### S06B.2 — Report Archive UI & Export
- **Scope & Dependency**: Arsip historis dan konsistensi ekspor Excel/PDF.
- **File Terdampak & Fungsi**: `src/ui/settings-screen.js`, `src/ui/final-report-page-builder.js`, `src/services/report-score-xlsx-adapter.js`.
- **Acceptance & Freeze Gate**: Ekspor dokumen konsisten dengan snapshot laporan terbit.

### S06C.1 — Competency Comparison Engine
- **Scope & Dependency**: Mesin kesetaraan kompetensi longitudinal.
- **File Terdampak & Fungsi**: `src/services/growth-analysis-service.js` (evaluasi kompetensi).
- **Acceptance & Freeze Gate**: Asesmen pembanding terisolasi dari perhitungan nilai utama.

### S06C.2 — Longitudinal AI Report
- **Scope & Dependency**: Integrasi narasi perkembangan ke prompt Gemini REST API.
- **File Terdampak & Fungsi**: `src/services/report-ai-service.js` (`buildReportPrompt`).
- **Acceptance & Freeze Gate**: Prompt menyertakan `comparisonSnapshot` tanpa mengubah nilai historis.

### S06D — Private Cloud Document & Media Storage
- **Scope & Dependency**: Penyimpanan berkas PDF/Excel final ke Supabase Storage.
- **File Terdampak & Fungsi**: `src/services/cloud-sync.js`, `src/config/supabase.js`.
- **Acceptance & Freeze Gate**: Berkas arsip terunggah aman ke cloud storage tanpa mengotori payload JSON sinkronisasi utama.

---

## 9. Mandatory Acceptance Scenarios

Standar ini menjamin terpenuhinya 12 skenario penerimaan berikut:
1. Generate PTS lalu buat STS pada semester yang sama tanpa kehilangan data PTS.
2. Membuka kembali arsip laporan PTS setelah STS diterbitkan.
3. Nilai akhir STS bersih dari pengaruh asesmen pembanding.
4. Konsistensi nilai antara ekspor Excel kelas dan PDF individual.
5. Transisi naik semester tanpa kehilangan riwayat penilaian siswa.
6. Transisi kenaikan kelas massal tanpa membuat `studentId` baru.
7. Proses kelulusan siswa tanpa menghapus rekam jejak historis (status alumni).
8. Perubahan rubrik tidak mengubah hasil laporan historis yang sudah diterbitkan.
9. Pemulihan cadangan data lama (backup JSON V8) berjalan sukses.
10. Sinkronisasi arsip antarperangkat secara konsisten melalui Supabase.
11. Resume batch tidak menduplikasi atau menimpa laporan siswa lain.
12. Klien versi lama tertolak atau terlindungi oleh mekanisme *minSupportedClientVersion*.

---

## 10. Metadata Commit & Reporting

- **Commit SHA Baseline Reference**: `d85839e` (relatif terhadap baseline acuan `e4598e2`).
- **Daftar Berkas Berubah**:
  - `docs/PJOK_ACADEMIC_LIFECYCLE_AND_REPORT_STANDARD_V1.md` (Diperbarui dengan standar definitif S06 Final Correction).
  - `bun.lock` (Diverifikasi dan dipulihkan identik).
