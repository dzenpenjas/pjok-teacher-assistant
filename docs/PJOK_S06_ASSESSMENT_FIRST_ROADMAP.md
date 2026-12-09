# PJOK — S06 Assessment First & Historical Protection Roadmap V1

**Status:** Aktif (S06A.1)  
**Repository:** `dzenpenjas/pjok-teacher-assistant`

## 1. Urutan Tahapan Aktif (Assessment-First Roadmap)

Sesuai arahan prioritas owner, implementasi kenaikan semester, kenaikan kelas, kelulusan, `studentClassMemberships`, dan cloud document storage ditunda. Urutan implementasi definitif difokuskan pada asesmen dan perlindungan data historis:

1. **S06A.1 — Historical Data Protection (Aktif)**
   - Proteksi penghapusan siswa dan kelas apabila terdapat riwayat akademik (hasil asesmen, laporan, absensi, pertumbuhan, observasi, atau siswa terikat).
   - Blokir operasi penghapusan jika dependensi ada (tanpa mengubah state / outbox).
   - Pertahankan fitur `archiveClass` sebagai alternatif pengarsipan kelas.

2. **S06B.1 — Multiple Report Identity**
   - Identitas laporan independen (`reportSeriesId`, `reportId`, revisi unik).
   - Pencegahan penimpaan laporan pada periode yang sama.

3. **S06B.2 — Report Archive & Export**
   - Akses arsip laporan historis.
   - Ekspor Excel dan PDF yang konsisten.

4. **S06C.1 — Assessment Comparison**
   - Perbandingan hasil asesmen antar periode.
   - Analisis perkembangan siswa.

5. **S06C.2 — Longitudinal AI Report**
   - Laporan AI berbasis analisis perkembangan longitudinal dari asesmen sebelumnya.

## 2. Catatan Migrasi Schema

Urutan migrasi schema akan disesuaikan dengan koleksi baru yang benar-benar diterapkan pada fase terkait. Pada tahap S06A.1, tidak ada perubahan skema atau migrasi data existing yang dilakukan.
