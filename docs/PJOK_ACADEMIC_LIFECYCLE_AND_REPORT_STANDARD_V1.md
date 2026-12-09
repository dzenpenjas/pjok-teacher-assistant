# PJOK Teacher Assistant — Academic Lifecycle & Report Architecture Standard V1 (S06)

## 1. Objective & Scope

Standar ini mendefinisikan arsitektur dan spesifikasi teknis untuk pengelolaan siklus hidup akademik (Academic Lifecycle) dan manajemen laporan perkembangan siswa jangka panjang (Longitudinal Report Architecture) dari Kelas 1 hingga Kelas 6 pada aplikasi PJOK Teacher Assistant.

Tujuan utama:
- **Identitas Permanen Siswa**: Setiap siswa memiliki `studentId` yang tidak berubah lintas tahun ajaran dan tingkat kelas.
- **Riwayat Akademik Longitudinal**: Riwayat penilaian, kehadiran, pertumbuhan (antropometri WHO 2007), dan laporan perkembangan tersimpan utuh dan dapat diakses kembali tanpa terhapus oleh kenaikan kelas atau pergantian semester.
- **Isolasi Laporan Berganda (Multiple Reports)**: Memungkinkan penerbitan laporan dalam semester yang sama (misalnya PTS dan STS) tanpa saling menimpa (*overwrite*).
- **Isolasi Penilaian Utama vs Pembanding**: Memisahkan bukti asesmen utama (*primary assessment evidence*) dari asesmen pembanding historis (*comparison assessment evidence*).
- **Kompatibilitas Cloud Sync & Offline-First**: Mendukung arsitektur *offline-first* dengan IndexedDB dan sinkronisasi atomik Supabase (S03-S05).

---

## 2. Audit Existing Source & Findings

Audit menyeluruh terhadap basis kode (`models.js`, `schema.js`, repositories, UI screens, `report-ai-service.js`, `growth-analysis-service.js`, dan adapter ekspor) mengonfirmasi temuan berikut:
1. **Kombinasi Upsert Report**: Saat ini `StudentReportRepository` menggunakan kunci gabungan (`studentId`, `classId`, `academicYearId`, `semesterId`) yang menyebabkan pembuatan laporan baru dalam semester yang sama secara tidak sengaja menimpa laporan sebelumnya.
2. **Ketiadaan Riwayat Keanggotaan Kelas**: Hubungan siswa dengan kelas saat ini bergantung langsung pada properti `classId` pada entitas siswa, sehingga mutasi kelas atau kenaikan tingkat akan mengubah state kelas saat ini tanpa riwayat penempatan masa lalu yang eksplisit.
3. **Pencampuran Bukti Asesmen**: Belum ada pembedaan terstruktur antara asesmen yang dihitung ke dalam nilai rapor periode berjalan (*primary*) dengan asesmen historis periode sebelumnya yang digunakan sebagai bahan perbandingan (*comparison*).
4. **Ekspor & Arsip Historis**: Excel dan PDF dihasilkan secara dinamis dari data aktif, sehingga perubahan data atau rubrik di masa depan dapat mengubah interpretasi dokumen historis yang telah diterbitkan sebelumnya.

---

## 3. Academic Lifecycle Standard

Siklus hidup akademik dirancang untuk mendukung transisi berikut dengan mempertahankan `studentId` permanen:
- **Pergantian Semester**: Transisi dari Semester 1 ke Semester 2 pada tahun ajaran yang sama; mempertahankan keanggotaan kelas, memperbarui konteks semester aktif.
- **Kenaikan Kelas Massal / Individual**: Transisi antar tahun ajaran (misalnya Kelas 3 ke Kelas 4). Siswa direkam ke dalam kelas baru melalui tabel/koleksi relasi keanggotaan kelas historis (`studentClassMemberships`), sementara profil dasar siswa tetap utuh.
- **Pindah Sekolah & Kelulusan**: Status siswa diperbarui menjadi `transferred` atau `graduated` (alumni), mengarsipkan seluruh riwayat tanpa menghapus data dari basis data.
- **Prinsip Utama**: Dilarang keras menggunakan *cascade delete* destruktif untuk proses kenaikan kelas atau mutasi akademik normal.

---

## 4. Assessment History Standard

Setiap hasil asesmen mempertahankan kontrak historis yang tidak berubah:
- Identitas siswa (`studentId`) dan sesi asesmen (`assessmentSessionId`).
- Periode akademik (`academicYearId`, `semesterId`) dan kelas saat asesmen dilakukan (`classId`).
- Snapshot butir soal dan rubrik historis (`itemsSnapshot`).
- Nilai asli, hasil per butir (`itemResults`), dan catatan guru autentik (`teacherNote`).
- Metadata metode, skala, dan arah penilaian.

Perubahan definisi asesmen di masa depan tidak boleh merusak atau mengubah hasil penilaian yang telah direkam sebelumnya.

---

## 5. Report Identity Standard (`reportSeriesId`)

Untuk mengatasi benturan laporan dalam semester yang sama (PTS vs STS), diperkenalkan kontrak identitas laporan berbasis seri (`reportSeriesId`):
- Setiap kelompok penerbitan (misalnya PTS Gasal 2026, STS Gasal 2026, Penilaian Akhir Semester) memiliki `reportSeriesId` unik.
- Struktur data `StudentReport` diperkaya dengan:
  - `id` (unik per dokumen laporan)
  - `reportSeriesId` (pengelompokan jenis laporan, misal `pts-gasal-2026`)
  - `reportTitle` (judul yang ramah dibaca, misal "Laporan Penilaian Tengah Semester Gasal")
  - `primaryAssessmentIds` (array ID sesi asesmen untuk nilai utama)
  - `comparisonAssessmentIds` (array ID sesi asesmen untuk perbandingan historis)
  - `comparisonSnapshot` (snapshot ringkasan capaian sebelumnya)
  - `status` (`draft`, `published`, `archived`)
  - `revision` (nomor revisi inkremental)
  - `publishedAt` (timestamp penerbitan resmi)

Penerbitan laporan baru dengan `reportSeriesId` berbeda tidak akan menimpa laporan lain dalam semester yang sama.

---

## 6. Report Scoring Isolation

Perhitungan nilai dan narasi laporan dipisahkan secara tegas:
1. **Primary Assessment Evidence**: Satu-satunya sumber data untuk kalkulasi nilai akhir dan status pencapaian periode berjalan.
2. **Comparison Assessment Evidence**: Sumber data analisis perkembangan historis (misal membandingkan capaian praktik bola besar saat ini dengan semester lalu).
3. **Historical Report Snapshot**: Konteks pendukung dari narasi laporan sebelumnya.

*Aturan Ketat*: Asesmen pembanding dilarang keras masuk ke dalam rumus kalkulasi nilai rapor utama. AI Engine dilarang menghitung ulang nilai akhir; seluruh skor numerik dihitung secara deterministik oleh sistem.

---

## 7. Longitudinal Comparison Standard

Untuk membandingkan kompetensi secara longitudinal lintas waktu, sistem menetapkan klasifikasi kesetaraan bukti:
- `COMPARABLE`: Materi, indikator, skala rubrik, dan modalitas setara secara numerik.
- `RELATED`: Berkaitan secara tema/materi tetapi memerlukan analisis kontekstual kualitatif.
- `NOT_COMPARABLE`: Tidak setara (tidak dapat dibandingkan secara langsung).
- `INSUFFICIENT_EVIDENCE`: Bukti tidak mencukupi.

Sistem tidak boleh membuat *mapping* kompetensi fiktif secara otomatis untuk data legacy; guru diberikan opsi saran dan konfirmasi manual.

---

## 8. AI Report Standard

AI Engine (berbasis `@google/genai` TypeScript SDK) tetap mempertahankan struktur komunikasi yang andal:
`Kekuatan → Aspek yang berkembang → Tindakan guru → Dukungan orang tua`

Guardrails ketat:
- Dilarang mengarang peningkatan atau perkembangan yang tidak didukung oleh `comparisonSnapshot` dan bukti asesmen.
- Dilarang mengubah atau menyimpulkan ulang skor nilai historis.
- Dilarang mengirimkan PII/identitas pribadi siswa yang tidak relevan ke API Gemini.

---

## 9. Report Archive & Document Standard

Arsip dokumen diorganisasikan secara hierarkis:
`Tahun Ajaran → Semester → Kelas → Kelompok Laporan (Series) → Siswa`

- **Snapshot Dokumen**: Ekspor Excel (`report-score-xlsx-adapter.js`) dan PDF individual/gabungan (`final-report-page-builder.js`) merekam data persis seperti saat laporan diterbitkan (`publishedAt`).
- **Penyimpanan Berkas Final**: Dokumen final PDF/Excel dapat disimpan ke dalam private Supabase Storage dengan referensi URL terstruktur, menghindari penyimpanan data biner mentah secara berlebihan di dalam dokumen JSON sinkronisasi utama.

---

## 10. Backward Compatibility & Migration

- Migrasi bersifat *additive* dan *idempoten*.
- Seluruh `studentId` dan laporan legacy yang sudah ada dipertahankan tanpa penghapusan.
- Kunci indeks baru menggunakan fallback penanda legacy apabila `reportSeriesId` belum terdefinisi pada data lama.
- Kontrak IndexedDB dan record-level sync Supabase (S04-S05) tetap selaras.

---

## 11. Implementation Roadmap

Roadmap implementasi dibagi menjadi tahapan terisolasi dengan kriteria *acceptance* yang ketat:
- **S06A.1 — Historical Data Protection**: Perlindungan read-only & snapshot pengaman data historis.
- **S06A.2 — Academic Lifecycle**: Manajemen keanggotaan kelas longitudinal dan kenaikan kelas non-destruktif.
- **S06B.1 — Multiple Report Identity**: Implementasi `reportSeriesId` untuk isolasi PTS, STS, dan PAS dalam semester yang sama.
- **S06B.2 — Report Archive UI & Export**: Antarmuka arsip historis dan konsistensi ekspor PDF/Excel.
- **S06C.1 — Competency Comparison Engine**: Mesin klasifikasi kesetaraan kompetensi (`COMPARABLE`, `RELATED`, dll).
- **S06C.2 — Longitudinal AI Report**: Integrasi analisis perkembangan longitudinal ke dalam prompt AI Engine.
- **S06D — Private Cloud Document & Media Storage**: Penyimpanan berkas PDF/Excel final di Supabase Storage.

---

## 12. Mandatory Acceptance Scenarios

1. Generate PTS lalu buat STS pada kelas dan semester yang sama tanpa menghilangkan atau menimpa data PTS.
2. Membuka kembali arsip laporan PTS setelah STS diterbitkan.
3. Memastikan nilai akhir STS bersih dari pengaruh asesmen pembanding.
4. Konsistensi nilai akhir antara ekspor Excel kelas dan PDF individual.
5. Transisi naik semester tanpa kehilangan riwayat penilaian siswa.
6. Transisi kenaikan kelas massal tanpa membuat `studentId` baru.
7. Proses kelulusan siswa tanpa menghapus rekam jejak historis (status alumni).
8. Perubahan definisi/rubrik asesmen tidak mengubah hasil atau laporan historis yang sudah diterbitkan.
9. Pemulihan cadangan data lama (backup JSON V8) berjalan sukses.
10. Sinkronisasi arsip antarperangkat secara konsisten melalui Supabase.
11. Resume batch tidak menduplikasi atau menimpa laporan siswa lain.
12. Klien versi lama tetap dapat membaca struktur data baru dengan aman (*backward compatible*).

---

## 13. Risks, Rejected Alternatives & Owner Approval Items

- **Alternative Rejected**: Menggunakan penghapusan data lama (*hard delete/overwrite*) saat kenaikan kelas untuk menghemat ruang penyimpanan lokal. Alasan ditolak: Menghilangkan rekam jejak longitudinal siswa dari Kelas 1 sampai Kelas 6 yang merupakan fungsi inti aplikasi penilai guru PJOK.
- **Approval Required**: Persetujuan *owner* terhadap penambahan tabel relasi keanggotaan kelas historis (`studentClassMemberships`) dan kolom `reportSeriesId` pada skema sinkronisasi Supabase sebelum implementasi source code dimulai.
