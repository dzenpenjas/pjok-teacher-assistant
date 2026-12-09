# PJOK — Academic Lifecycle & Report Standard V1

**Status:** Candidate final untuk persetujuan owner dan freeze desain.  
**Repository:** `dzenpenjas/pjok-teacher-assistant`  
**Baseline:** `9e633d5f9b5e4d29e306a250f9ffb86c694cb3a2`  
**Baseline aplikasi sebelum dokumentasi S06:** `e4598e20e126da55fb2297a00a9c1eb340e51880`.

## 1. Tujuan dan batas kewenangan

Satu siswa memiliki satu identitas permanen, riwayat kelas dan asesmen lintas periode, serta sejumlah laporan independen. Laporan STS dapat mengulas bukti PTS tanpa menimpa PTS atau mengubah nilai akhir STS. Nama PTS/STS/SAS merupakan label pilihan guru, bukan kunci identitas atau urutan kronologis yang diasumsikan sistem.

Pertahankan rumus penilaian, AI resilience, privasi, offline-first, backup, dan sinkronisasi S01–S05. Perubahan kontrak hanya dilakukan bila diperlukan. Tidak ada perubahan production, migrasi SQL, atau perubahan aplikasi yang diotorisasi hanya dengan persetujuan dokumen ini. Implementasi dilakukan per tahap dan memerlukan audit commit serta persetujuan owner.

## 2. Bukti audit baseline

| Sumber | Bukti dan konsekuensi |
|---|---|
| `src/repositories/student-report-repository.js`, `upsertForStudent`, `findByStudentAndContext` | Identitas lama adalah studentId + classId + academicYearId + semesterId; laporan dalam periode sama dapat tertimpa. |
| `src/ui/classes-screen.js`, `getPendingKey`, batch generation, daftar laporan, ekspor | Pending, lookup, save, dan ekspor masih mengasumsikan satu laporan per periode. Perubahan repository saja tidak cukup. |
| `src/data/models.js`, `createStudent`, `createAssessmentSession`, `createAssessmentResult` | Student memiliki satu classId. Sesi asesmen memiliki snapshot item/rubrik, tetapi metode dan metadata lain belum seluruhnya dibekukan; periode harus ditelusuri dari sesi pembelajaran atau bukti lain yang sah. |
| `src/repositories/student-repository.js`, `src/repositories/class-repository.js`, `deleteCascade` | Penghapusan dapat menghilangkan asesmen, laporan, observasi, dan riwayat lain. `archiveClass` mempertahankan data dan menonaktifkan jadwal. |
| `src/ui/classes-screen.js`, `buildSelectedReportContext`; `src/services/growth-analysis-service.js`, `calculateReportScoring` | Semua asesmen terpilih masuk kalkulasi. Pembanding perlu jalur tersendiri. Sumber asesmen kelas disaring berdasarkan classId, belum secara eksplisit berdasarkan periode pada jalur yang diaudit. |
| `src/services/report-score-xlsx-adapter.js`, `buildFinalScoreRows`; `src/ui/final-report-page-builder.js`, `createFinalReportPage` | Keduanya memakai reportScoring.overallReportScore jika tersedia. Excel mendahulukan beberapa atribut profil aktif; PDF menerima parameter sekolah dan tanggal. Ekspor belum menjamin identitas historis maupun artefak byte-identik. |
| `src/storage/storage.js`, `src/storage/indexed-db-storage.js`, `src/data/schema.js` | Schema aplikasi V8, IndexedDB authoritative, daftar koleksi digunakan dalam normalisasi dan verifikasi. Perubahan koleksi harus melewati seluruh jalur. |
| `supabase/migrations/20261209000000_s04_private_workspace_sync.sql` | `pjok_records` dan change feed menggunakan whitelist koleksi; `_pjok_validate_record` memvalidasi record; `pjok_upload_initial` mengunci schemaVersion 8 dan daftar koleksi. Payload JSONB mendukung field tambahan secara prinsip, bukan jaminan kompatibilitas otomatis. |
| `src/services/report-ai-service.js`, `gemini-model-service.js` | AI laporan menggunakan Gemini REST API melalui fetch. Pertahankan proyeksi konteks, fallback, retry, pacing, cooldown, penghentian batch, dan diagnostik. |
| `bun.lock` | Hash baseline: `7c2b377c4dc3e7dbffdbc5656501ffc78c757c29`; hash pada `d85839e`: `65003917f374cdc04b02ede69af7f93a54d5fd4b`. Audit `9e633d5` masih menunjukkan tidak identik. Pulihkan dari baseline, bukan regenerasi lockfile. |

Nama fungsi di bawah yang tidak dinyatakan sebagai bukti existing adalah kontrak usulan, bukan klaim bahwa fungsi sudah tersedia.

## 3. Kontrak data dan invariant

Semua ID adalah string nonkosong, opaque, stabil; ID record baru menggunakan generator ID aman existing atau UUID. Tanggal kalender memakai YYYY-MM-DD; timestamp memakai ISO 8601 UTC. Tidak gunakan nama, label PTS/STS, atau nomor urut sebagai identitas. Referensi harus berada dalam workspace yang sama. Data yang tidak diketahui tetap null dengan alasan eksplisit, bukan nilai rekaan.

### 3.1 Student dan kelas

Pertahankan `students.id`, profil dan referensi existing. Tambahkan `lifecycleStatus: active | transferred | graduated | archived` (default active untuk data yang diketahui aktif). `classId` adalah proyeksi kelas aktif untuk kompatibilitas, bukan sumber riwayat. Untuk siswa nonaktif, proyeksi boleh menyimpan kelas terakhir tetapi seluruh daftar aktif wajib mengecualikannya. Jangan gunakan proyeksi sebagai penentu riwayat. Pertahankan ID kelas, tahun ajaran, semester lama. Kelas baru untuk tahun baru; tidak mengganti grade/tahun pada kelas bersejarah untuk menaikkan kelas.

### 3.2 studentClassMemberships (koleksi baru, S06A.2)

| Field | Kontrak |
|---|---|
| id | ID unik per episode, required |
| studentId, classId, academicYearId, semesterId | Referensi required; kelas dan semester harus sesuai tahun ajaran |
| joinedAt, leftAt | Timestamp awal dan akhir; leftAt null untuk episode aktif; joinedAt dapat null hanya untuk legacy tidak diketahui |
| status | active atau closed |
| exitReason | null untuk aktif; semester_completed, promoted, retained, class_transfer, school_transfer, graduated, correction untuk closed |
| provenance | verified atau legacy_inferred; alasan ketidakpastian jika ada |
| createdAt, updatedAt | Timestamp |

Maksimal satu episode aktif per siswa per semester; tidak boleh ada interval episode tumpang tindih dalam semester. Setelah perpindahan, episode lama ditutup dan episode baru dibuat; siswa yang kembali ke kelas lama mendapat ID episode baru. Kelulusan dan pindah sekolah menutup episode tanpa membuka episode baru. Episode ditutup tidak boleh ditimpa demi perubahan kelas aktif. Koreksi historis eksplisit, beralasan, dengan bukti dan audit. Tidak menyimpulkan keanggotaan masa lalu semata dari classId sekarang.

### 3.3 Assessment history

Pertahankan koleksi, ID, rumus dan hasil existing. Sesi asesmen harus memiliki `classId`, `academicYearId`, `semesterId`, tanggal, title, purpose, definitionId dan bila tersedia sessionId pembelajaran. Tambahkan snapshot immutable saat asesmen mulai direkam: itemsSnapshot, rubricSnapshot, materials, assessmentType, method, unit, direction, maxValue, metadata kompetensi/indikator/kesulitan dan versi snapshot. Pertahankan nilai per butir, numericScore, numericValue, averageRubricScore, formattedValue, note, recordedAt dan referensi siswa/sesi pada hasil. Nilai kosong bukan nol. Jangan ubah rumus existing.

Koreksi hasil adalah operasi terotorisasi yang eksplisit; laporan terbit tetap merujuk snapshot lama. Perubahan definisi tidak boleh mengubah metadata yang dipakai untuk membaca atau menghitung hasil historis. Legacy: gunakan snapshot existing dan relasi sesi pembelajaran yang sah; jika periode, metode atau kesetaraan tidak dapat dibuktikan, tandai unknown dan minta konfirmasi. Jangan mengisi dari periode aktif secara diam-diam. Snapshot laporan legacy tidak boleh direkalkulasi menggunakan definisi terkini.

### 3.4 reportSeries (koleksi baru, S06B.1)

Satu kelompok laporan kelas menyimpan konfigurasi bersama, termasuk sebelum batch dimulai atau ketika batch belum menghasilkan satu pun laporan. Koleksi ini dipilih agar identitas seri tidak bergantung pada keberadaan laporan siswa atau label yang dapat berubah.

| Field | Kontrak |
|---|---|
| id | reportSeriesId, required, opaque |
| title | Judul buatan guru, required |
| classId, academicYearId, semesterId | Referensi required untuk seri baru |
| primaryAssessmentIds | Array ID sesi utama unik |
| comparisonAssessmentIds | Array ID sesi pembanding unik, tidak beririsan dengan utama |
| scoringConfig | Snapshot konfigurasi konversi existing |
| reportDetails | Snapshot konfigurasi bagian laporan existing |
| rosterSnapshot | ID siswa target, kelas dan periode saat seri dibuat; perubahan target harus eksplisit |
| status | draft, active, archived; bukan status publikasi tiap siswa |
| configRevision | Integer >=1; konfigurasi dibekukan selama batch dan setelah ada laporan; perubahan sumber/nilai memerlukan seri baru atau prosedur revisi seri eksplisit yang tidak merusak laporan terbit |
| createdAt, updatedAt | Timestamp |
| provenance | native atau legacy; legacy boleh menyimpan konteks tidak lengkap dengan penanda |

Seri dapat berisi beberapa asesmen utama atau laporan nonasesmen yang sah sesuai fitur existing. Tanpa asesmen utama, nilai akhir kosong. Tidak ada pembuatan nilai dari pembanding. Pemilihan pembanding eksplisit; saran otomatis boleh ditampilkan tanpa otomatis mengaktifkannya. Pembanding harus lebih awal dari bukti utama yang dibandingkan, berdasarkan tanggal/bukti aktual; bukan label.

### 3.5 studentReports (koleksi existing, perluasan kontrak)

Satu record adalah satu revisi laporan individual. `id` adalah ID fisik revisi dan identitas record sync. `reportId` adalah identitas logis tetap bagi pasangan (reportSeriesId, studentId). Jangan menyamakan reportId dengan ID revisi baru.

| Field | Kontrak |
|---|---|
| id | ID revisi unik; pertahankan id legacy |
| reportId | Identitas logis stabil; unik untuk pasangan seri dan siswa |
| reportSeriesId, studentId, classId, academicYearId, semesterId | Referensi; konteks harus cocok dengan seri, kecuali legacy berstatus tidak pasti |
| reportTitle | Snapshot judul |
| revision | Integer positif; unik per reportId |
| previousRevisionId | ID revisi sebelumnya, null pada revisi pertama |
| status | draft, published; publikasi lama tidak diubah menjadi draft |
| primaryAssessmentIds, comparisonAssessmentIds | Snapshot pilihan seri, array unik |
| reportContext | Snapshot siswa, kelas, bukti utama, pengaturan laporan, reportScoring, observasi dan pertumbuhan existing |
| comparisonSnapshot | Snapshot hasil perbandingan terstruktur; boleh kosong |
| draft | Struktur narasi existing; jangan mengganti kontrak bagian AI yang masih dipakai renderer |
| identitySnapshot | Nama/NIS siswa, nama/grade kelas, tahun/semester, sekolah, guru, identitas penandatangan jika digunakan |
| aiMetadata | Metadata existing, tidak menyimpan API key atau PII dalam diagnostik |
| generatedAt, createdAt, updatedAt, publishedAt | Timestamp; publishedAt null pada draft |
| snapshotHash | SHA-256 canonical snapshot konten saat publish; null sebelum publish; format canonical versioned, tidak mencakup metadata sync atau hash itu sendiri |
| provenance | native atau legacy; konteks tidak diketahui eksplisit |

Invariant: satu reportId per pasangan seri-siswa; satu record per pasangan reportId-revision; maksimal satu draft terbuka per reportId. Published revision immutable; status arsip seri tidak mengubah isi record terbit. Revisi baru menyalin konten terbit lalu diedit; revisi terbit lama tetap dapat dipilih. Simpan draft hanya dengan ID revisi yang tepat dan expected revision penyimpanan. Jangan menggunakan fallback lookup pertama berdasarkan periode. Business idempotency untuk create/resume berdasarkan seri+siswa+target revisi; operationId outbox hanya idempotency transport. Dua perangkat membuat draft pada target sama: jangan memilih salah satu diam-diam; deteksi konflik, pertahankan kedua kandidat dalam mekanisme recovery, minta penyelesaian eksplisit. Server harus menegakkan invariant bisnis sebelum perubahan lintas perangkat dinyatakan siap; client-only checks tidak cukup. ID deterministik collision-safe untuk reportId/target revisi atau mekanisme klaim atomik server boleh dipilih pada B.1 setelah pembuktian; jangan memakai concatenation ambigu.

## 4. Siklus akademik dan perlindungan data

### 4.1 Perlindungan minimum (S06A.1)

Audit semua jalur hapus siswa/kelas, termasuk tindakan langsung repository, UI, batch dan impor/replace. Normal academic operations tidak boleh memanggil cascade delete. Pada tahap ini, tanpa menambah schema: blok hard delete entitas yang memiliki data akademik terkait dengan alasan yang jelas; gunakan archiveClass existing bila sesuai; jangan memperkenalkan soft delete siswa jika daftar aktif belum mampu menghormatinya. Entitas tanpa dependensi boleh dihapus melalui konfirmasi existing. Penghapusan permanen riwayat bukan fitur normal; bila diperlukan untuk hak penghapusan data, desain terpisah yang terotorisasi, tidak dijalankan secara otomatis. Jangan menjanjikan bahwa backup biasa melindungi dari semua penghapusan cloud.

### 4.2 Transisi periode (S06A.2)

Preview target tahun/semester/kelas dan seluruh siswa terdampak; pilih naik kelas, tinggal kelas, pindah rombel, pindah sekolah, lulus atau tidak diproses. Validasi periode target dan referensi; kelas target sesuai grade dan tahun; tidak ada penempatan ganda; tidak mengubah ID siswa. Semester baru menutup episode semester lama dan membuat episode baru pada kelas sama. Tahun baru menempatkan siswa pada kelas baru; alumni/pindah sekolah tidak memperoleh episode aktif baru. Jadwal lama tidak otomatis diaktifkan pada periode baru.

Bekukan daftar target dan expected storage revision sebelum konfirmasi; perubahan state setelah preview membatalkan preview. Satu operasi bisnis memiliki ID stabil, dan menerapkan perubahan episode, status/proyeksi siswa, konteks periode dan jadwal yang relevan secara atomik dengan outbox. Jangan mengklaim atomic lintas cloud sebelum ukuran grup, kontrak RPC dan pengujian membuktikannya. Jika batas ukuran grup tidak memungkinkan transaksi penuh, HOLD desain sampai protokol staging/recovery aman disetujui; tidak membagi tanpa jaminan. Verifikasi read-back lokal; kegagalan lokal tidak boleh melaporkan sukses. Status lokal berhasil/cloud pending/cloud synced dibedakan. Konflik server tidak melakukan rollback atau overwrite diam-diam; gunakan recovery/penyelesaian eksplisit existing. Retry operasi identik tidak boleh membuat episode tambahan. Simpan backup recovery sesuai jalur existing sebelum transisi massal.

## 5. Laporan dan analisis perkembangan

### 5.1 Pemisahan sumber

`primaryEvidence` diproyeksikan ke `reportContext.assessments` existing; hanya sumber ini masuk `calculateReportScoring`. `comparisonEvidence` menghasilkan `comparisonSnapshot` terpisah. Laporan AI lama opsional sebagai konteks naratif nonotoritatif; nilai resmi berasal dari hasil asesmen/snapshot tervalidasi. PTS 70 dan STS 90 menghasilkan nilai STS 90 jika STS satu-satunya sumber utama, bukan 80. Rangkuman semester boleh memilih beberapa sumber utama secara eksplisit; aturan scoring existing tetap berlaku.

Validasi hasil berdasarkan siswa, periode sumber, sesi, tanggal, kelengkapan, dan kelas historis; jangan membatasi pembanding lintas tahun pada classId aktif. Jangan mencampur bukti siswa lain. Nilai tidak lengkap tetap tidak lengkap. Tidak mengubah formula konversi atau skala yang sedang dipakai.

### 5.2 Kesetaraan kompetensi

Butir asesmen baru memiliki `competencyId`, `indicatorId`, modalitas (oral/written/practice/observation), tingkat kesulitan/versi instrumen, skala dan makna rubrik, metode, satuan, direction dan versi kontrak yang dibekukan. ID kompetensi/indikator stabil berasal dari katalog atau mapping guru, tidak diturunkan dari nama yang dapat berubah. Katalog terpisah hanya bila kebutuhan terbukti; tahap C.1 menentukan penyimpanan minimal sebelum patch.

- COMPARABLE: kompetensi, indikator, modalitas, kesulitan, metode, satuan, arah, dan makna tingkat setara; kedua nilai valid. Perbandingan numerik boleh dihitung.
- RELATED: materi/kompetensi berhubungan tetapi indikator atau instrumen berbeda; hanya uraian kualitatif berbasis bukti.
- NOT_COMPARABLE: bukti berbeda atau tidak layak dibandingkan.
- INSUFFICIENT_EVIDENCE: skor, metadata atau bukti kesetaraan tidak mencukupi.

Normalisasi skala saja tidak membuktikan kesetaraan. Lisan menyebutkan gerak dan praktik melakukan gerak bukan pengukuran yang sama. Legacy dapat disarankan berdasarkan materi/teks soal, tetapi guru mengonfirmasi kesetaraan beserta alasan dan metadata; konfirmasi tidak boleh mengesampingkan ketidaksetaraan yang diketahui. Jika tidak dapat dibuktikan, tetap RELATED/INSUFFICIENT. Tidak menggunakan similarity AI sebagai izin otomatis menghitung delta.

### 5.3 comparisonSnapshot

Versi kontrak, timestamp, ID sumber, daftar pasangan bukti utama/pembanding (ID sesi, item, hasil, tanggal, nilai mentah, skala, unit, arah, metadata instrumen), klasifikasi, alasan, sumber mapping dan konfirmasi guru bila ada. Delta numerik hanya COMPARABLE, menggunakan current minus previous pada satuan setara; interpretasi higher_better/lower_better terpisah. Nilai rubrik ordinal dinyatakan perubahan tingkat, bukan persentase pertumbuhan. Tidak menyimpulkan perkembangan kesehatan atau sebab-akibat dari perubahan skor. Data tanpa pasangan tidak dianggap menurun. Untuk beberapa pembanding, tampilkan pasangan berurutan menurut tanggal; jangan menggandakan pasangan dalam agregat. Simpan snapshot yang digunakan pada laporan, bukan menghitung ulang saat dibuka.

### 5.4 AI dan komunikasi

Integrasi pada service laporan existing. AI menerima bukti utama dan ringkasan pasangan pembanding yang minimal; tidak mengirim arsip penuh atau identitas yang tidak perlu. Pertahankan proyeksi privasi existing dan uji field pembanding baru, catatan bebas, serta kegagalan tanpa bocoran PII. Gunakan referensi anonim yang konsisten bila diperlukan; ID internal asli tidak perlu dikirim. Pertahankan kontrak output existing, bagian kekuatan, aspek berkembang, tindakan guru, dukungan orang tua; narasi mudah dipahami, tidak menghakimi. AI tidak menghitung skor resmi atau mengarang peningkatan. Validasi output dan kaitannya dengan bukti; klaim numerik berasal dari mesin, bukan teks AI bebas. Kegagalan generate tidak mengubah laporan terbit. Pertahankan retry, fallback, kuota, pacing, queue dan recovery yang telah bekerja; jangan mengubah model/timeout untuk fitur ini tanpa bukti kebutuhan. Ukuran konteks dibatasi; hilangkan duplikasi, bukan bukti penting.

## 6. UI, batch, publikasi dan arsip

Guru memilih kelas/periode, membuat atau memilih kelompok laporan, menentukan judul dan sumber utama, opsional memilih pembanding, meninjau konfigurasi, generate individu/batch, review/edit, dan publish eksplisit. Gunakan UI existing sebanyak mungkin; jangan membuat wizard wajib jika kontrol sederhana cukup. Arsip: tahun ajaran > semester > kelas > seri > siswa > revisi. Daftar laporan menampilkan tanggal, status, kelengkapan dan nama seri. Riwayat dapat dibuka lintas periode tanpa mengubah periode aktif.

Batch membekukan workspace, seri, configRevision, daftar target, periode, sumber dan konfigurasi scoring. Bukti per siswa yang dipakai harus konsisten dengan snapshot/versi sumber yang dibekukan; jika berubah, pause/review daripada diam-diam mencampur. Pending key, progress, resume/retry, pencarian saved report, autosave dan ekspor harus memakai seri dan target revisi yang tepat. Retry hanya siswa gagal/belum diproses; laporan sukses tidak digandakan. Perubahan konteks/periode/workspace saat menunggu AI tidak boleh merelabel atau menyimpan hasil ke target lain. Draft yang belum tersimpan tidak boleh disajikan sebagai laporan terbit atau diekspor sebagai arsip resmi; preview draft diberi label.

Publish membekukan snapshot identitas, nilai, narasi, sumber, tanggal dan konfigurasi; hash canonical dapat diverifikasi; perubahan berikutnya harus menjadi revisi baru. PDF dan Excel memakai `reportContext.reportScoring.overallReportScore` yang sama, tanpa mengambil nilai pembanding atau menghitung ulang dari data aktif. Ekspor historis memakai identitySnapshot, reportTitle dan tanggal terbit, bukan profil/kelas/sekolah aktif. Batch export memilih satu seri dan revisi terbit yang eksplisit; tidak mencampur draft, seri atau periode. Tampilkan jumlah siswa yang siap/tidak siap. Pertahankan desain A4 dan uji overflow, bukan menambah halaman tanpa evaluasi.

Snapshot terstruktur menjamin konten historis, bukan byte-identik PDF/XLSX setelah renderer berubah. File final byte-identik baru dijamin setelah tahap D menyimpan binary aktual saat diterbitkan/diarsipkan, hash SHA-256 dan metadata file. Jangan mengklaim file legacy tersedia jika sebelumnya tidak pernah disimpan.

## 7. Penyimpanan, migrasi dan kompatibilitas

### 7.1 Kontrak storage

Pertahankan IndexedDB authoritative, recovery, backup dan outbox existing. V8 sekarang memiliki 18 koleksi; perubahan A.1 tidak memerlukan schema bump bila hanya guard. A.2 memperkenalkan studentClassMemberships dengan schema V9; B.1 memperkenalkan reportSeries dengan schema V10. Nomor ini merupakan kontrak target bertahap, tidak diterapkan sebelum masing-masing gate. Update `COLLECTIONS`, initial state, normalizer, backup/restore, change detection, IndexedDB validation, sync client dan semua consumer schema. Tidak memerlukan upgrade fisik IndexedDB hanya karena schema payload berubah, kecuali audit membuktikan kebutuhan.

Supabase tetap menggunakan `pjok_records`, change feed dan RPC existing sebagai arsitektur. Tambah whitelist koleksi pada constraint dan validator terkait, daftar snapshot upload/pull/initialization serta uji validasi schemaVersion yang sesuai setiap tahap. Field JSONB tambahan tidak otomatis membutuhkan kolom baru. Penegakan invariant lintas record, versi protokol dan immutability published dapat membutuhkan perubahan validator/RPC/index; dokumentasikan kebutuhan spesifik dan uji RLS, workspace isolation, idempotency, concurrency, recovery. Jangan ubah SQL production sebelum migration test disposable dan persetujuan owner.

### 7.2 Pencegahan client lama — server-side wajib

Metadata versi atau Service Worker saja tidak melindungi server dari client lama. Sebelum mengaktifkan kontrak baru di production, perkenalkan protokol RPC ber-versi (misalnya v2 untuk initial upload dan push/pull/status terkait) dengan validasi schema/protokol server yang eksplisit. Verifikasi jalur write seluruh RPC existing. Saat cutover, tolak mutasi dari RPC legacy untuk workspace yang sudah di-upgrade (termasuk initial upload dan replay yang dapat menulis), melalui guard server atau pencabutan execute pada endpoint lama sesuai strategi rollout. Respons harus jelas: CLIENT_UPGRADE_REQUIRED; jangan menerima write legacy hanya karena auth valid. Jangan mengandalkan string versi yang dikirim client sebagai bukti keamanan; validasi kontrak payload, izin dan invariant record di server. Pull legacy yang tidak dapat merepresentasikan koleksi baru harus ditolak/ditangani secara aman agar tidak menghilangkan data saat sinkronisasi. Uji client V8 asli terhadap server baru, bukan hanya client baru yang mengirim nomor versi lama.

Rollout: backup lokal/cloud dan verifikasi, selesaikan pending V8 atau simpan recovery terpisah, deploy client/migrasi server yang kompatibel dalam jendela terkontrol, hentikan write legacy sebelum data baru dibuat, migrasikan workspace atomik/terverifikasi, aktifkan protokol baru, uji dua perangkat. Jika perangkat lama masih offline, ia dapat tetap mengubah salinan lokal (tidak bisa dicegah dari server); saat kembali, server menolak write lama, data/outbox lokal dipertahankan untuk pemulihan dan rekonsiliasi eksplisit. Tidak auto-clear/reinitialize. Tidak downgrade schema setelah data baru diterbitkan; rollback operasional berupa pause/read-only/recovery terotorisasi, bukan restore destruktif. Rincian implementasi guard dan rollout harus diuji pada A.2 sebelum V9 production dan diulang pada B.1 sebelum V10.

### 7.3 Migrasi data legacy

Migrasi additive, idempotent, mempertahankan semua ID existing dan payload historis yang tersedia. Backup V8 dapat diimpor melalui migrator, tidak langsung menimpa workspace baru. Keanggotaan legacy dibuat hanya dari classId + konteks akademik yang dapat dibuktikan; tandai legacy_inferred, jangan mengarang tanggal awal atau riwayat kelas sebelumnya. Jika relasi periode tidak pasti, tempatkan pada daftar review nonaktif sampai guru mengonfirmasi. ID migrasi stabil agar rerun tidak menduplikasi episode. Laporan legacy: pertahankan record.id dan konten; reportId dapat menggunakan id lama; revision=1; kelompok legacy ditentukan dari konteks kelas/periode dan konfigurasi sumber yang terbukti setara. Bila pengelompokan tidak pasti, buat seri legacy terpisah yang stabil; jangan menganggap semua laporan lama PTS atau STS. Status publikasi lama tidak diasumsikan published jika tidak ada bukti; beri label legacy, pertahankan snapshot, dan minta tindakan eksplisit untuk publikasi. Jangan mengubah skor atau membuat tanggal terbit palsu. Laporan yang sudah tertimpa sebelum migrasi tidak dapat dipulihkan kecuali masih ada backup/artefak yang sah.

Verifikasi jumlah record per koleksi, ID, relasi, nilai, hash snapshot dan outbox; dry-run backup sintetis/legacy dan disposable Supabase. Jika invariant gagal, hentikan tanpa mengganti data; laporkan record yang perlu review. Pengujian backup dan pemulihan harus mencakup V8 ke V9/V10, offline restart, konflik dan perangkat lama.

## 8. Arsip file final (S06D)

Private Supabase Storage, bukan public bucket. Metadata artefak menyimpan ID, revisionId atau seri+manifest revisi yang dipakai, objectPath opaque, MIME, byteLength, SHA-256, createdAt, status pending/ready/failed, dan versi renderer bila tersedia. Object key unik per artefak; jangan overwrite file final. Pilih koleksi metadata atau field JSONB sesuai audit D; jangan menambah koleksi tanpa migrasi kontrak. RLS/policy storage harus mengikat akses ke workspace terotorisasi, bukan percaya path dari client; unduhan terautentikasi atau signed URL singkat saat diminta, bukan URL publik permanen. Validasi upload dan checksum/read-back sebelum ready; retry idempotent, rekonsiliasi orphan/pending, kuota dan offline behavior eksplisit. Simpan binary aktual PDF/XLSX di storage objek/lokal yang sesuai, bukan base64 dalam sync JSON. Foto mengikuti kebijakan privasi tersendiri. Tidak mengklaim atomic antara database dan object storage; gunakan status dan recovery. Pengguna dapat mengunduh snapshot historis yang tersimpan tanpa generate AI ulang.

## 9. Roadmap dan freeze gates

Nama file berikut adalah lokasi existing yang telah diketahui atau area yang harus diverifikasi sebelum patch; fungsi baru merupakan usulan. Setiap tahap: audit source terfokus, patch scope minimum, test, review diff/commit dan freeze terpisah. Tidak menghapus dependency, mengganti AI engine, atau memperluas scope tanpa alasan terbukti.

| Tahap | Scope / dependency | File dan kontrak | Pengujian dan gate |
|---|---|---|---|
| S06A.1 | Guard operasi destruktif; tidak menunggu V9 | student-repository, class-repository, app.js dan UI consumer penghapusan; tidak ubah storage/SQL | Siswa/kelas berdependensi ditolak tanpa perubahan state/outbox; entitas kosong dapat dihapus; archive tetap bekerja; kegagalan persistensi dilaporkan; regression existing PASS |
| S06A.2 | Setelah A.1; lifecycle dan V9 | models/schema, repositori siswa/kelas/periode, service lifecycle, UI; storage/backup/sync/SQL hanya untuk kontrak baru; snapshot metadata asesmen/validasi periode | Preview stale, naik semester, naik kelas, tinggal kelas, pindah-kembali, lulus, gagal transaksi, retry idempotent, backup V8, client lama ditolak server, dua perangkat, SQL/RLS disposable PASS; production migration owner-approved |
| S06B.1 | Setelah A.2; multiple report identity V10 | reportSeries, studentReports, app.js, classes-screen, batch-report-selection, models/schema, storage/sync/SQL; semua lookup/pending/save/export consumer | PTS→STS keduanya tersimpan; draft/edit/publish/revisi terisolasi; resume/failure/period change; konkurensi dua perangkat; immutable publish dan guard legacy; migrasi V9/V8; regression/integration PASS |
| S06B.2 | Setelah B.1; archive UI/export | classes-screen, final-report-page-builder, report-pdf-layout, report-score-xlsx-adapter, UI arsip; snapshot identity dan manifest ekspor | Buka periode lama; PDF/XLSX nilai sama; perubahan nama/grade/sekolah/rubrik tidak mengubah konten; draft tidak masuk arsip; export campur seri ditolak; A4/mobile review PASS |
| S06C.1 | Setelah B.1 dan kontrak snapshot A.2; comparison engine | Modul comparison terfokus, model metadata butir/snapshot, UI mapping, scoring boundary | COMPARABLE/RELATED/NOT_COMPARABLE/INSUFFICIENT; skor kosong/nol; unit/direction; rubrik beda; lisan vs praktik; legacy; lintas kelas/semester; PTS 70 STS 90; test deterministik PASS |
| S06C.2 | Setelah C.1 dan B.2; AI comparison | report-ai-service, classes-screen, batch snapshot, validator/output dan renderer terkait | Prompt hanya bukti sah; klaim tanpa dukungan ditolak/ditandai; PII projection; tidak ubah skor; kegagalan mempertahankan arsip; timeout/fallback/resume regression; uji Gemini production sintetis/terotorisasi PASS |
| S06D | Setelah B.2; private artifacts/media; integrasi C.2 bila diperlukan | Storage adapter, metadata, UI unduh/recovery dan policy SQL storage terpisah | RLS dua akun, upload retry, hash, offline, failed upload, exact file re-download, orphan recovery, tidak bocor URL/PII; disposable integration + real device PASS |

Setelah S06: S07 end-to-end meliputi backup/restore, offline/reconnect, isolation, konflik, perangkat lama, lifecycle, penilaian, AI, arsip dan ekspor. S08 freeze production hanya setelah pengujian perangkat nyata dan recovery terbukti. Freeze desain bukan kelulusan implementasi. Setiap gate membutuhkan bukti aktual; kegagalan/skip dicatat, tidak diklaim PASS.

## 10. Mandatory acceptance scenarios

1. Generate PTS dan STS di semester sama tanpa menimpa laporan PTS.
2. Buka kembali PTS setelah STS dibuat dan diterbitkan, termasuk revisi lama.
3. Nilai akhir STS tidak dipengaruhi pembanding; PTS 70, STS 90 menghasilkan STS 90 dalam contoh satu sumber utama.
4. Excel dan PDF seri/revisi yang sama memiliki nilai akhir identik dan identitas historis.
5. Naik semester tanpa kehilangan riwayat penilaian atau keanggotaan.
6. Naik kelas massal tanpa studentId baru dan tanpa episode ganda.
7. Kelulusan/pindah sekolah tanpa menghapus riwayat atau membuka episode baru.
8. Perubahan rubrik/definisi/profil/sekolah tidak mengubah snapshot terbit.
9. Backup JSON V8 dipulihkan melalui migrasi additive, idempotent, tanpa kehilangan record.
10. Arsip tersinkronisasi antarperangkat dan akun terisolasi; konflik tidak overwrite diam-diam.
11. Resume batch tidak menggandakan atau menimpa laporan lain; kegagalan generate tidak mengubah laporan terbit.
12. Client V8 asli tidak dapat menulis kontrak baru; pending offline dipertahankan dan recovery eksplisit.
13. Penghapusan kelas/siswa berdependensi ditolak pada A.1; archive existing aman.
14. Laporan dengan data tidak setara/kurang tidak mengarang delta; nilai null bukan nol.
15. Dua perangkat bersaing membuat/menerbitkan laporan tidak melanggar uniqueness atau immutability.
16. File final D dapat diunduh ulang dengan hash yang sama dan akses akun lain ditolak.

## 11. Keputusan dan batas freeze

Dipilih: dua koleksi baru bertahap (membership dan series), revisi pada studentReports existing, server-side protocol gate, snapshot immutable dan pembanding terpisah. Ditolak: overwrite berdasarkan semester, ID membership komposit, menambah tabel SQL domain tanpa kebutuhan, menghitung ulang arsip dari profil/definisi aktif, menggabungkan skor pembanding ke nilai utama, menyimpan binary dalam sync JSON, dan mengandalkan Service Worker untuk mencegah client lama menulis.

Keputusan desain ini memerlukan persetujuan owner. Detail implementasi yang masih memerlukan pembuktian: invariant bisnis server dan strategi ID deterministik/claim, ukuran grup mutasi lifecycle, prosedur cutover V9/V10, mapping legacy ambigu, metadata dan policy storage artefak. Semua merupakan gate eksplisit, bukan izin mengarang implementasi. Tidak ada fitur S06 yang telah diuji hanya karena dokumen ini dibuat.

Repository hygiene: pulihkan `bun.lock` persis dari `e4598e2`, verifikasi blob SHA, jangan ubah package.json/package-lock atau dependency lain. Dokumentasi ini tidak memerlukan perubahan source aplikasi. Laporan commit harus menyebut file aktual yang berubah, bukan klaim berdasarkan niat.
