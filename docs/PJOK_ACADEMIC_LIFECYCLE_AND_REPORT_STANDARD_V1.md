# PJOK Teacher Assistant — Academic Lifecycle & Report Architecture Standard V1 (S06 Targeted Correction)

## 1. Objective & Repository Hygiene

Dokumen ini merupakan revisi dan koreksi terarah (*targeted correction*) dari Standar Arsitektur Siklus Hidup Akademik dan Pelaporan Longitudinal (S06). Standar ini menetapkan batasan desain, kontrak data definitif, dan roadmap implementasi tanpa mengubah kode sumber aplikasi yang sedang berjalan.

- **Repository Hygiene**: Pengelolaan dependency (`package.json`, `bun.lock`) dipertahankan secara stabil tanpa menghapus pustaka utilitas pengujian yang diperlukan (`fake-indexeddb`, `@google/genai`, dll.).
- **Zero Source Modification**: Tahap ini murni perancangan standar arsitektur dan dokumentasi spesifikasi teknis.

---

## 2. Definitive Data Contracts

Untuk mendukung riwayat akademik dari Kelas 1 sampai Kelas 6 serta penerbitan laporan berganda dalam semester yang sama, kontrak data V8 diperluas secara aditif:

### A. `studentClassMemberships` (Koleksi Baru)
Merekam riwayat keanggotaan kelas siswa secara eksplisit lintas tahun ajaran dan semester.
- `id` (String, Required): Format `scm-[studentId]-[classId]-[academicYearId]`.
- `studentId` (String, Required): Referensi ke entitas siswa (`students.id`).
- `classId` (String, Required): Referensi ke kelas (`classes.id`).
- `academicYearId` (String, Required): Referensi ke tahun ajaran (`academicYears.id`).
- `semesterId` (String, Required): Referensi ke semester (`semesters.id`).
- `status` (String, Required): Enum (`active`, `promoted`, `retained`, `transferred`, `graduated`).
- `joinedAt` (String, ISO8601): Timestamp awal keanggotaan.
- `leftAt` (String, ISO8601 | null): Timestamp akhir keanggotaan (jika mutasi/lulus).
- `updatedAt` (String, ISO8601): Timestamp pemutakhiran data.

### B. `reportSeriesId` & `StudentReport` Extension
Mencegah benturan laporan dalam semester yang sama (misalnya PTS vs STS).
- `id` (String, Required): Identifikasi unik dokumen laporan individual.
- `reportSeriesId` (String, Required): Identifikasi kelompok seri laporan (misal `pts-gasal-2026-3a`).
- `studentId` (String, Required): Referensi ke siswa.
- `classId` (String, Required): Referensi ke kelas saat laporan diterbitkan.
- `academicYearId` (String, Required): Referensi tahun ajaran.
- `semesterId` (String, Required): Referensi semester.
- `reportTitle` (String, Required): Judul resmi laporan (misal "Laporan Penilaian Tengah Semester").
- `primaryAssessmentIds` (Array<String>): Daftar ID sesi asesmen untuk kalkulasi nilai utama.
- `comparisonAssessmentIds` (Array<String>): Daftar ID sesi asesmen untuk perbandingan historis.
- `reportContext` (Object): Snapshot data konteks siswa dan asesmen.
- `comparisonSnapshot` (Object): Ringkasan capaian perbandingan historis.
- `draft` (Object): Isi narasi (`strengths`, `developing`, `teacherAction`, `parentSupport`, `growth`, `nutritionAdvice`, `teacherNote`).
- `status` (String): Enum (`draft`, `published`, `archived`).
- `revision` (Number): Nomor revisi inkremental (mulai dari 1).
- `generatedAt` (String): Timestamp pembuatan draf.
- `publishedAt` (String | null): Timestamp penerbitan resmi.

*Aturan Uniqueness & Idempotency*: Kombinasi `reportSeriesId` + `studentId` bersifat unik di dalam satu periode akademik. Idempotensi dijamin melalui pengecekan `operationId` pada Persistent Outbox (S02).

---

## 3. Storage Compatibility & Supabase SQL Whitelist

- **APP_SCHEMA_VERSION**: Dinaikkan dari v8 ke v9 secara aditif pada migrasi S06.
- **COLLECTIONS**: 18 koleksi dasar (S01) ditambah koleksi `studentClassMemberships`.
- **IndexedDB & LocalStorage**: IndexedDB bertindak sebagai *authoritative storage* dengan *atomic transaction* (S02), sementara LocalStorage dipertahankan sebagai cadangan *recovery reserve*.
- **Supabase SQL Whitelist & JSONB**: Penambahan tabel baru (`student_class_memberships`) dan penambahan kolom pada tabel laporan dilakukan melalui migrasi SQL Supabase terstruktur (`supabase/migrations/`). Penambahan kolom fleksibel menggunakan tipe `JSONB` untuk payload narasi dan snapshot.

---

## 4. Academic Lifecycle Mechanics

- **Preview Kenaikan Kelas**: Antarmuka pratinjau menampilkan daftar siswa dengan status usulan kenaikan (`Promoted`, `Retained`, `Graduated`).
- **Pindah Rombel & Mutasi**: Dicatat melalui penutupan `leftAt` pada `studentClassMemberships` lama dan pembukaan record baru dengan `classId` tujuan.
- **Pencegahan Duplikasi & Transaksi Atomik**: Mutasi akademik dijalankan dalam transaksi atomik IndexedDB + Outbox.
- **Perlindungan Cascade Delete**: Operasi *cascade delete* dilarang keras untuk mutasi akademik normal. Penghapusan kelas atau siswa menggunakan prinsip *soft delete* / *tombstone* guna melindungi rekam jejak historis alumni.

---

## 5. Report Archive, Draft, Publish & Revision

- **Lifecycle Laporan**: Draft (`status: draft`) dapat disunting berulang kali. Setelah diterbitkan (`status: published`), laporan dibekukan (*immutable*) dengan mencatat `publishedAt` dan hash snapshot.
- **Revisi**: Penyuntingan pascapenerbitan memicu pembuatan draf baru dengan peningkatan nomor `revision`, sementara versi terbit sebelumnya diarsipkan ke riwayat revisi.
- **Sumber Kebenaran (Source of Truth)**: Data nilai pada ekspor Excel (`src/services/report-score-xlsx-adapter.js`) dan PDF (`src/ui/final-report-page-builder.js`) membaca secara langsung dari snapshot data yang disetujui pada `StudentReport`, sehingga perubahan profil siswa atau rubrik di masa depan tidak mengubah dokumen historis yang telah diterbitkan.

---

## 6. Longitudinal Comparison & Score Isolation

- **Kontrak Identitas Kompetensi**: Butir soal dan asesmen dihubungkan dengan takonomi materi dan indikator yang stabil.
- **Kesetaraan Rubrik**: Diklasifikasikan menjadi `COMPARABLE`, `RELATED`, `NOT_COMPARABLE`, atau `INSUFFICIENT_EVIDENCE`.
- **Isolasi Nilai**: Asesmen pembanding (`comparisonAssessmentIds`) murni berfungsi sebagai konteks naratif perkembangan longitudinal dan dilarang masuk ke dalam rumus aritmatika skor utama (*primary evidence*).

---

## 7. AI Engine Architecture

- **Teknologi**: Menggunakan `@google/genai` TypeScript SDK (model Gemini 3.8 / 2.5 Flash) melalui *server-side proxy* atau *direct fetch* yang aman.
- **Resilience**: Mempertahankan mekanisme *retry*, *circuit breaker*, *request pacing*, *model resolver* (S0/S0.1), serta aturan privasi ketat (penghilangan PII siswa sebelum dikirim ke model).

---

## 8. Implementation Roadmap (S06A.1 — S06D)

Setiap tahapan didasarkan pada audit basis kode aktual dan fungsi terkait:

### S06A.1 — Historical Data Protection
- **Scope & Dependency**: Pengamanan data historis dari penimpaan tidak sengaja.
- **File Terdampak**: `src/storage/storage.js`, `src/storage/indexed-db-storage.js`.
- **Fungsi Terkait**: `saveState`, `replaceState`, `verifyPersistedIntegrity`.
- **Kontrak Data**: Validasi revisi ketat (`expectedRevision`).
- **Migrasi**: Idempotent read-back verification.
- **Tests & Acceptance**: Lolos `storage-s01-foundation.test.js` & `storage-s02-indexeddb.test.js`.
- **Freeze Gate**: 100% lulus uji integritas penyimpanan offline.

### S06A.2 — Academic Lifecycle
- **Scope & Dependency**: Manajemen keanggotaan kelas longitudinal.
- **File Terdampak**: `src/data/schema.js`, `src/repositories/student-repository.js`, `src/repositories/class-repository.js`.
- **Fungsi Terkait**: `createStudentMembership`, `promoteClassBatch`.
- **Kontrak Data**: `studentClassMemberships`.
- **Migrasi**: Pembuatan keanggotaan default dari relasi `classId` existing.
- **Tests & Acceptance**: `class-management.test.js`.
- **Freeze Gate**: Riwayat siswa dari kelas 1-6 terpetakan tanpa duplikasi ID.

### S06B.1 — Multiple Report Identity
- **Scope & Dependency**: Isolasi penerbitan laporan berganda dalam semester yang sama (PTS, STS, PAS).
- **File Terdampak**: `src/repositories/student-report-repository.js`, `src/ui/classes-screen.js`.
- **Fungsi Terkait**: `saveStudentReport`, `runBatchReportGeneration`.
- **Kontrak Data**: `reportSeriesId`, `StudentReport` extension.
- **Migrasi**: Penambahan `reportSeriesId` default pada laporan legacy.
- **Tests & Acceptance**: `report-batch.test.js`.
- **Freeze Gate**: Generate PTS lalu STS tidak saling menimpa.

### S06B.2 — Report Archive UI & Export
- **Scope & Dependency**: Antarmuka arsip historis dan konsistensi ekspor Excel/PDF.
- **File Terdampak**: `src/ui/settings-screen.js`, `src/ui/final-report-page-builder.js`, `src/services/report-score-xlsx-adapter.js`.
- **Fungsi Terkait**: `exportData`, `createFinalReportPage`.
- **Kontrak Data**: Published snapshot records.
- **Migrasi**: -
- **Tests & Acceptance**: `report-details.test.js`, `assessment-xlsx-adapter.test.js`.
- **Freeze Gate**: Ekspor Excel dan PDF memiliki nilai akhir identik dengan laporan terbit.

### S06C.1 — Competency Comparison Engine
- **Scope & Dependency**: Mesin perbandingan kompetensi antar asesmen.
- **File Terdampak**: `src/services/growth-analysis-service.js` (atau modul perbandingan baru).
- **Fungsi Terkait**: `evaluateCompetencyEquivalence`.
- **Kontrak Data**: Klasifikasi `COMPARABLE` / `RELATED` / `NOT_COMPARABLE`.
- **Tests & Acceptance**: Unit test perbandingan kompetensi.
- **Freeze Gate**: Asesmen pembanding terisolasi dari kalkulasi skor utama.

### S06C.2 — Longitudinal AI Report
- **Scope & Dependency**: Integrasi analisis perkembangan ke prompt AI.
- **File Terdampak**: `src/services/report-ai-service.js`.
- **Fungsi Terkait**: `buildReportPrompt`, `generateStudentReportWithAI`.
- **Kontrak Data**: `comparisonSnapshot`.
- **Tests & Acceptance**: `report-ai-service.test.js`.
- **Freeze Gate**: Prompt AI menerima konteks perbandingan tanpa mengubah nilai historis.

### S06D — Private Cloud Document & Media Storage
- **Scope & Dependency**: Penyimpanan berkas PDF/Excel final di Supabase Storage.
- **File Terdampak**: `src/services/cloud-sync.js`, `src/config/supabase.js`.
- **Fungsi Terkait**: `uploadReportDocumentToCloud`.
- **Kontrak Data**: Supabase Storage bucket URLs.
- **Tests & Acceptance**: `cloud-sync-s05.integration.js`.
- **Freeze Gate**: Berkas arsip tersinkronisasi aman di cloud tanpa membebani payload JSON sinkronisasi utama.

---

## 9. Constraints & Compliance

- **Zero Source Modification**: Sesuai instruksi, tidak ada perubahan kode sumber aplikasi (`src/`, `test/`, `server.js`, `service-worker.js`, dll.) yang dilakukan pada sesi ini. Perubahan murni pada dokumentasi standar `docs/PJOK_ACADEMIC_LIFECYCLE_AND_REPORT_STANDARD_V1.md`.
- **Commit & Reporting**: Dokumen telah diperbarui dan siap untuk diaudit serta disetujui oleh *owner*.
