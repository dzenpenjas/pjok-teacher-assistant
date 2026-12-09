# PJOK Storage & Cloud Sync Standard V1 (Revisi S01.1)

Status: **Ditetapkan (Tahap S01.1 — Finalisasi Fondasi Penyimpanan Lokal & Kesiapan Sinkronisasi)**  
Baseline Aplikasi: `pjok-teacher-assistant` (Schema V8, Offline-First PWA / Web / Capacitor Android)

> **Catatan Ruang Lingkup S01 / S01.1:** Dokumen ini menetapkan standar arsitektur penyimpanan lokal saat ini serta spesifikasi teknis mengikat untuk sinkronisasi awan (Supabase) dan migrasi IndexedDB pada tahap berikutnya (**S02+**). Pada tahap **S01 / S01.1**, aplikasi **tidak** memasang Supabase SDK, **tidak** mengaktifkan login/auth, dan **tidak** mengimplementasikan IndexedDB dahulu. Seluruh perubahan S01.1 memfinalisasi integritas gateway lokal, validasi identitas change detection, dan konsistensi standar arsitektur S02+.

---

## 1. Prinsip Arsitektur Inti & Batas Konektivitas

1. **Asesmen Lokal Tetap Offline-First; AI & Cloud Membutuhkan Internet:**
   - Seluruh alur mengajar dan asesmen PJOK lokal (manajemen kelas, siswa, sesi belajar, presensi, penilaian, pemeriksaan pertumbuhan, observasi, draft rapor lokal, dan backup JSON manual) harus berjalan 100% offline tanpa koneksi internet maupun akun cloud.
   - Fitur **AI** (pembuatan laporan & rubrik via Gemini) serta **Cloud Auth & Sync** (Supabase) secara eksplisit membutuhkan koneksi internet aktif dan tidak boleh memblokir operasi lokal saat perangkat offline.
2. **Satu Project Supabase & Dua Akun Guru Independen (Kebutuhan Awal S02+):**
   - Aplikasi terhubung ke **satu project Supabase** tunggal.
   - Pada tahap awal aktivasi cloud, project melayani **dua akun guru independen** dengan ruang data privat masing-masing (tidak ada berbagi kelas, siswa, maupun nilai lintas guru).
   - Autentikasi menggunakan **login email dan password**; **registrasi publik (*public sign-up*) dinonaktifkan sementara** (akun awal dibuat/dikelola secara administratif).
3. **Satu Sumber Data Lokal yang Authoritative:**
   - UI, layanan sesi, generator rapor, dan modul ekspor hanya membaca/menulis data bisnis melalui **Storage Gateway** (`src/storage/storage.js`) dan **Repository Layer** (`src/repositories/*`).
   - Pada S01/S01.1, penyimpanan authoritative berada di `window.localStorage` pada kunci tunggal `pjokTeacherAssistant.state` melalui antarmuka **Storage Adapter** sinkron.
   - Pada S02+, mesin penyimpanan lokal bermigrasi ke **IndexedDB dengan transaksi asinkron** di mana pembaruan data lokal dan antrean *sync outbox* disimpan dalam **satu transaksi yang sama**.
4. **Verifikasi Penyimpanan Lokal Sebelum Sukses UI:**
   - Tidak ada operasi CRUD, penilaian, presensi, pemeriksaan pertumbuhan, impor paket asesmen, atau generasi rapor yang boleh menampilkan status sukses, mereset form/dirty flag, menutup modal secara destruktif, atau memindahkan kursor ke siswa/butir berikutnya apabila penulisan ke penyimpanan lokal gagal atau verifikasi baca-ulang (*read-after-write*) gagal.
5. **Skema Bisnis V8 Dipertahankan:**
   - `APP_SCHEMA_VERSION = 8` dan struktur ke-18 koleksi bisnis dipertahankan penuh agar data existing, formula WHO/skor/penilaian, prompt/queue/model resolver AI, PDF/Excel, dan hosting GitHub Pages (`./` relative path) tetap kompatibel 100%.

---

## 2. Klasifikasi Data: Bisnis vs Operasional Lokal & Kredensial

Pemisahan tegas antara **data bisnis** (masuk backup & kandidat sinkronisasi cloud S02+) dengan **data kredensial/operasional perangkat** (selalu tetap lokal, dilarang masuk ekspor backup JSON maupun sinkronisasi cloud):

| Kategori | Kunci / Lokasi | Masuk Backup JSON? | Kandidat Cloud Sync (S02+)? | Keterangan |
| --- | --- | --- | --- | --- |
| **18 Koleksi Bisnis (`COLLECTIONS`)** | `pjokTeacherAssistant.state[collection]` | **Ya** | **Ya** | Seluruh entitas sekolah, guru, tahun ajaran, semester, kelas, siswa, catatan, tag, sesi, jadwal, presensi, aktivitas, definisi/sesi/hasil asesmen, pertumbuhan, observasi, rapor |
| **Konteks Akademik Aktif** | `activeAcademicYearId`, `activeSemesterId` | **Ya** | **Ya** | Menentukan tahun ajaran & semester aktif lintas sesi/perangkat |
| **Status Navigasi & UI Transien** | `currentScreen`, `activeSessionId`, `session`, `updatedAt` (root) | Disertakan di JSON state lokal (tidak memicu delta substansial) | **Tidak** | Tidak dianggap perubahan substansial data dan tidak boleh menimpa perangkat lain |
| **API Key Gemini** | `pjokTeacherAssistant.geminiApiKey` | **TIDAK PERNAH** | **TIDAK PERNAH** | Rahasia perangkat lokal; wajib disaring saat ekspor/restore |
| **Katalog, Preferensi & Cooldown Model AI** | `pjokTeacherAssistant.geminiModelCatalog`, `geminiModelPrefs`, `geminiModelCompat`, `geminiRateCooldown` | **TIDAK PERNAH** | **TIDAK PERNAH** | Cache & telemetri operasional AI lokal perangkat |
| **Snapshot Pengaman & Metadata Backup** | `pjokTeacherAssistant.safetySnapshot`, `pjokTeacherAssistant.backupMetadata` | **TIDAK PERNAH** | **TIDAK PERNAH** | Cadangan pemulihan lokal & penanda backup lokal |
| **Token Auth / Sesi Cloud & Flag Runtime** | Dikelola memori / storage SDK terpisah; `_storageStatus`, `_storageReadOnly`, `_storageError`, `_storageRevision` | **TIDAK PERNAH** | **TIDAK PERNAH** | Dilarang keras bocor ke `exportStateAsJson()` |

---

## 3. Ke-18 Koleksi Authoritative (Schema V8)

Seluruh koleksi berada pada `COLLECTIONS` (`src/data/schema.js`) dan wajib memiliki repository terdaftar di `createRepositoryContext()` (`src/repositories/repository-context.js`):

1. `schools` — Profil sekolah (invarian singleton: maksimal 1 record)
2. `academicYears` — Tahun ajaran (`isActive` disinkronkan dengan `activeAcademicYearId`)
3. `semesters` — Semester (`academicYearId`, `isActive` disinkronkan dengan `activeSemesterId`)
4. `teachers` — Profil guru PJOK (invarian singleton: maksimal 1 record)
5. `classes` — Data rombongan belajar (`status`: `active` | `archived`)
6. `students` — Data siswa (`classId`, `photo` base64/URL, `tagIds`, `noteIds`)
7. `studentNotes` — Catatan naratif siswa (`studentId`)
8. `studentTags` — Tag kondisi/perhatian khusus siswa
9. `sessions` — Sesi pembelajaran PJOK (`status`, `state`, `timeline`, invarian maksimal 1 sesi `active`)
10. `schedules` — Jadwal mengajar mingguan (`classId`, `dayOfWeek`, `startTime`, `endTime`, `active`)
11. `attendanceRecords` — Rekap kehadiran siswa per sesi (`sessionId`, `studentId`)
12. `sessionActivities` — Rangkaian aktivitas dalam sesi (`sessionId`)
13. `assessmentDefinitions` — Master instrumen & rubrik asesmen PJOK (`items`, `sourceMeta`)
14. `assessmentSessions` — Pelaksanaan asesmen di kelas/sesi (`definitionId`, `sessionId`, `classId`, `itemsSnapshot`)
15. `assessmentResults` — Nilai siswa per sesi asesmen (`assessmentSessionId`, `studentId`, `definitionId`, `itemResults`)
16. `growthRecords` — Data antropometri TB/BB siswa (`studentId`, `date`, `heightCm`, `weightKg`)
17. `studentObservations` — Catatan observasi lapangan siswa (`sessionId`, `studentId`)
18. `studentReports` — Rapor naratif PJOK & skor rapor siswa (`studentId`, `classId`, `academicYearId`, `semesterId`)

---

## 4. Standar Storage Gateway & Adapter Boundary (`src/storage/storage.js`)

1. **Diferensiasi Status Pembacaan & Perlindungan Kegagalan Baca:**
   - Gateway wajib membedakan secara tegas antara:
     - `empty`: kunci penyimpanan benar-benar belum ada/kosong (boleh ditulis state awal).
     - `storage_unavailable`: kegagalan membaca dari `localStorage` (`SecurityError`, akses diblokir, dsb.).
     - `corrupt`: payload non-kosong namun JSON rusak, bukan objek valid, atau `schemaVersion` tidak valid.
     - `unsupported_version`: data memiliki `schemaVersion > APP_SCHEMA_VERSION`.
   - Kegagalan pembacaan (`storage_unavailable`, `corrupt`, `unsupported_version`) **dilarang keras** diperlakukan sebagai state kosong yang boleh ditulis kembali:
     - `loadState()` mengembalikan fallback berpenanda baca-saja (`_storageReadOnly: true`, `_storageRevision: null`) dan `saveState()` wajib menolak penulisan kembali atas state tersebut (`readFailureBlocked: true`).
     - `saveState()` (tanpa `force`) juga menolak penulisan apabila kondisi storage saat ini berstatus `storage_unavailable`, `corrupt`, atau `unsupported_version`.
     - `replaceState()` wajib membatalkan operasi secara instan apabila pembacaan data sebelumnya (`adapterGetItem`) gagal.
2. **Stale-State & Optimistic Revision Protection:**
   - Setiap data existing yang tersimpan memiliki revisi penulisan monoton (`_storageRevision >= 1`).
   - Penulisan `saveState(nextState, { expectedRevision })` wajib menolak penulisan basi (*stale state*) meliputi:
     - `expectedRevision` yang tidak cocok dengan revisi aktual di storage (termasuk `0` ketika storage sudah berada pada revisi `>= 1`).
     - State kandidat yang membawa `_storageRevision: 0` saat data tersimpan sudah berada pada revisi `>= 1`.
     - State kandidat yang tidak menyertakan `_storageRevision` yang valid (`null` / `undefined` / non-numerik) ketika terdapat data existing di storage.
3. **Verifikasi Read-After-Write, Safety Snapshot, dan Rollback Terverifikasi:**
   - `createSafetySnapshot()` wajib melakukan verifikasi baca-ulang pada `pjokTeacherAssistant.safetySnapshot` sebelum mengizinkan migrasi atau `replaceState()`.
   - `saveState()` dan `replaceState()` wajib melakukan `verifyPersistedIntegrity(candidate, readBack)` setelah penulisan.
   - Apabila terjadi kegagalan tulis atau ketidakcocokan read-back:
     - Rollback dilakukan secara eksplisit ke `previousRaw` / `safetySnapshot`, **lalu diverifikasi kembali melalui read-back** sebelum mengklaim data berhasil dipulihkan (`rolledBack`, `rollbackVerified`).
     - Sebelum menimpa storage saat rollback, gateway wajib membaca kondisi storage aktual untuk memastikan **perubahan lebih baru dari tab lain tidak ikut tertimpa** (`rollbackConflict` / `concurrentTabConflict`).
     - Gateway **dilarang** memanggil `window.alert()` secara langsung.
4. **Keterbatasan Atomic Locking LocalStorage Lintas Tab:**
   - `window.localStorage` bersifat sinkron per pemanggilan `getItem`/`setItem`, tetapi **tidak memiliki mekanisme compare-and-swap (CAS) atomik maupun penguncian transaksi ACID lintas tab browser**.
   - Celah *Time-of-Check to Time-of-Use* (TOCTOU) antara pembacaan dan penulisan ketika dua tab aktif secara bersamaan diminimalkan melalui guard `_storageRevision`, `expectedRevision`, serta inspeksi revisi sebelum rollback, namun baru dapat dihilangkan sepenuhnya pada S02+ melalui transaksi asinkron IndexedDB (dan Web Locks API bila diperlukan).
5. **Penulisan Atomik Memori untuk Mutasi Jamak:**
   - Mutasi majemuk (`markAllPresent`, batch `createGrowthRecord`, `loadDefaultActivities`, `batchImportAssessmentPackage`, `deleteCascade` kelas/siswa) wajib membaca state terkini (`loadState()`), membentuk state akhir lengkap di memori, lalu melakukan **satu kali** penulisan ke gateway.

---

## 5. Standar Identitas Record & Deduplikasi Logis

### 5.1 Pembuatan ID Baru (`createId(prefix)`)
- ID baru wajib tahan tabrakan lintas perangkat/sesi/platform (Browser Desktop, PWA Android/iOS, Capacitor Android):
  - Prioritas 1: `crypto.randomUUID()` (dengan prefix `${prefix}-${uuid}`).
  - Prioritas 2: `crypto.getRandomValues(Uint8Array)` terformat hex + stempel waktu + penghitung monotonik proses.
  - Fallback akhir: stempel waktu base36 + penghitung monotonik + entropi acak.
- **Aturan Kompatibilitas:** Semua ID existing (baik format lama maupun singleton seperti `"school-singleton"` / `"teacher-singleton"`) **tetap dipertahankan tanpa migrasi paksa**.

### 5.2 Kunci Identitas Logis untuk Deduplikasi & Upsert (S01 & S02+ Sync)
Selain primary key `id`, koleksi relasional memiliki kunci identitas logis (*natural composite key*) agar duplikasi akibat sinkronisasi offline/multi-perangkat atau impor ulang dapat dideteksi tanpa menimpa record yang berbeda:

| Koleksi | Kunci Identitas Logis | Aturan Penanganan |
| --- | --- | --- |
| `schools` | Singleton (`id` atau slot tunggal) | Maksimal 1 record aktif |
| `teachers` | Singleton (`id` atau slot tunggal) | Maksimal 1 record aktif |
| `academicYears` | `name` (dinormalisasi trim/lowercase) | Mencegah duplikasi tahun ajaran aktif yang sama |
| `semesters` | `(academicYearId, name)` | Unik per tahun ajaran |
| `classes` | `(academicYearId || academicYear, name, grade)` | Diidentifikasi oleh `id`; nama+tahun digunakan untuk pencocokan tampilan |
| `students` | `(classId, studentNumber)` bila NIS/nomor siswa terisi; fallback `id` | Nomor siswa tidak boleh menimpa siswa berbeda secara diam-diam saat impor |
| `attendanceRecords` | `(sessionId, studentId)` | Upsert per siswa dalam satu sesi pembelajaran |
| `assessmentDefinitions` | `sourceMeta.fingerprint` / `sourceMeta.externalCode` (untuk paket impor) atau `id` | Mendukung identifikasi paket asesmen yang sama |
| `assessmentSessions` | `(sessionId, definitionId, classId)` atau `id` | Satu sesi asesmen per definisi dalam konteks sesi/kelas terkait |
| `assessmentResults` | `(assessmentSessionId, studentId)` | Upsert satu hasil per siswa per sesi asesmen |
| `growthRecords` | `(studentId, date)` | Satu catatan pemeriksaan per siswa per tanggal pemeriksaan (atau update catatan tanggal yang sama) |
| `studentReports` | `(studentId, classId, academicYearId, semesterId)` (atau `studentId` pada konteks semester aktif) | Satu dokumen rapor aktif per siswa per periode/kelas |
| `schedules` | `(dayOfWeek, startTime, endTime, classId)` | Validasi anti-bentrok jadwal aktif di hari yang sama |

---

## 6. Standar Migrasi Aman, Invarian, dan Pemulihan Backup

1. **Deteksi Startup Non-Destruktif (`loadStateWithStatus()`):**
   - Jika `localStorage` tidak dapat diakses (`storage_unavailable`), JSON rusak (`corrupt`), atau `schemaVersion > APP_SCHEMA_VERSION` (`unsupported_version`): **data mentah di `localStorage` TIDAK BOLEH ditimpa atau direset otomatis.** Aplikasi menampilkan diagnostik aman beserta opsi mengunduh raw backup.
2. **Safety Snapshot Terverifikasi Sebelum Migrasi (`runSafeStartupMigration()`):**
   - Apabila data lokal menggunakan `schemaVersion < APP_SCHEMA_VERSION`, wajib dibuat `safetySnapshot` yang **terverifikasi baca-ulang** terlebih dahulu sebelum menyimpan hasil migrasi.
   - Jika snapshot gagal atau penulisan migrasi gagal, data lama dipertahankan/dipulihkan dan terverifikasi agar data existing tidak pernah hilang.
3. **Pelestarian Konflik Invarian:**
   - Fungsi murni `normalizeState()` tetap mempertahankan perilaku invarian deterministiknya untuk transformasi in-memory, namun inspeksi startup (`inspectStateIntegrity()`) mendeteksi apabila data mentah memiliki konflik invarian (`schools.length > 1`, `teachers.length > 1`, >1 sesi `active`) agar startup tidak menimpa data mentah secara diam-diam sebelum guru memeriksa/mengamankan cadangan.
4. **Keamanan Backup JSON (`src/storage/backup.js`):**
   - `exportStateAsJson()` mengekspor state bisnis yang disanitasi dari segala properti kredensial/token/kunci AI maupun flag runtime storage.
   - `inspectBackupJson()` mendukung validasi ketat V8 dan kompatibilitas mundur cadangan lama V1–V7, serta menolak V9+ dengan pesan jelas.
   - `importStateFromJson()` selalu melewati `replaceState()` yang memverifikasi pembacaan sebelumnya, membuat safety snapshot terverifikasi, melakukan verifikasi integritas per record, dan melakukan rollback terverifikasi yang menghormati perubahan terbaru dari tab lain.

---

## 7. Standar Deteksi Perubahan Substantif Tingkat Record (`src/storage/change-detection.js`)

Untuk menjadi fondasi **Sync Outbox** di S02 tanpa mengirim data ke mana pun pada S01/S01.1:

1. **Integritas Identitas Record Sebelum Pembentukan `Map` / Delta:**
   - Sebelum membentuk `Map` ataupun delta pada koleksi mana pun, `validateCollectionRecordIdentities()` wajib memeriksa seluruh record pada koleksi asal dan tujuan:
     - Mendeteksi record bukan objek valid.
     - Mendeteksi ID kosong, `null`, `undefined`, atau bukan string valid (dilarang membuat ID sintetis seperti `__anon_*`).
     - Mendeteksi **ID duplikat** dalam koleksi yang sama.
   - **Dilarang** mengabaikan, menimpa dalam `Map`, atau menghapus record bermasalah secara otomatis.
   - Apabila integritas identitas record bermasalah pada salah satu dari 18 koleksi, pembentukan delta dan pembuatan signature **wajib dihentikan** dengan `RecordIdentityError`.
2. **Cakupan 18 Koleksi & Cascade Delete:**
   - Mencakup **seluruh 18 koleksi** di `COLLECTIONS` serta konteks aktif (`activeAcademicYearId`, `activeSemesterId`).
   - Pembandingan berbasis **ID record** (`item.id`) yang independen terhadap urutan array, mengklasifikasikan `created`, `updated`, dan `deleted` (termasuk ringkasan *tombstone* akibat *cascade delete* siswa/kelas).
3. **Bidang yang Diabaikan sebagai Perubahan Substantif:**
   - Root: `currentScreen`, `activeSessionId`, `session`, `updatedAt`, `_storageRevision`, `_storageStatus`, `_storageReadOnly`, `_storageError`.
   - Tingkat record: `updatedAt` diabaikan apabila tidak ada perubahan bidang konten lain pada record tersebut.

---

## 8. Standar Keamanan Service Worker & Offline Assets (`service-worker.js`)

1. **Batasan Strict Same-Origin & Scope:**
   - Handler `fetch` hanya boleh melayani cache untuk permintaan `GET` dengan `origin` yang sama (`requestUrl.origin === scopeOrigin`) dan berada dalam scope registrasi PWA (mendukung subpath GitHub Pages `./`).
2. **Bypass Mutlak untuk Endpoint Sensitif & Eksternal:**
   - Wajib langsung `return` (melewati cache & offline interception) untuk:
     - Permintaan lintas origin (`requestUrl.origin !== self.location.origin`),
     - `/api/` atau endpoint backend aplikasi,
     - Gemini API (`generativelanguage.googleapis.com`),
     - Supabase API / Storage / Auth (`*.supabase.co`, `*.supabase.in`, `*.supabase.net`),
     - Endpoint autentikasi / OAuth / session (`/auth/`, `/oauth`, `accounts.google.com`, `oauth2.googleapis.com`).
3. **Kelengkapan Asset Offline:**
   - Setiap modul ES yang dapat dijangkau dari `src/app.js` wajib terdaftar pada `APP_ASSETS` dengan jalur relatif `./` agar startup offline tetap berfungsi di web, PWA, maupun GitHub Pages subpath.

---

## 9. Spesifikasi Arsitektur IndexedDB, Multi-Akun, dan Supabase Sync (S02+ — Belum Diimplementasikan di S01.1)

### 9.1 Kebijakan Autentikasi & Isolasi Akun Lokal
1. **Satu Project Supabase & Dua Akun Guru Independen:**
   - Satu project Supabase menampung dua akun guru awal yang terpisah sepenuhnya secara data.
   - Metode masuk adalah **login email dan password** via Supabase Auth.
   - **Registrasi publik dinonaktifkan sementara** pada pengaturan Auth Supabase agar akses hanya dimiliki akun guru yang telah ditetapkan.
   - Setiap akun memiliki tepat **satu workspace privat** (`unique (owner_user_id)`).
2. **Isolasi Penyimpanan Lokal Berdasarkan `auth.uid()`:**
   - Pada S02+, store/database IndexedDB lokal wajib dipartisi per `auth.uid()` (misalnya `pjok_idb_${authUid}` atau composite key berpartisi `owner_user_id`), terpisah dari ruang penyimpanan pra-login.
3. **Perlindungan Data Existing Pra-Login:**
   - Data existing lokal yang dibuat sebelum fitur login aktif **tidak boleh otomatis dikaitkan, diklaim, atau diunggah ke suatu akun guru tanpa persetujuan eksplisit** pengguna melalui alur konfirmasi sadar.
4. **Keamanan Logout & Pergantian Akun:**
   - **Logout tidak boleh menghapus perubahan lokal maupun entri outbox yang belum tersinkronisasi** untuk `auth.uid()` tersebut; antrean tetap terjaga di ruang penyimpanan terpartisi sampai pengguna kembali login dan sinkronisasi selesai.
   - **Pergantian akun tidak boleh menampilkan data akun sebelumnya:** saat akun berubah dari `uid_A` ke `uid_B` (atau ke sesi keluar), seluruh state memori, cache UI, dan referensi aktif wajib dibersihkan dan diarahkan secara eksklusif ke namespace `uid_B`.

### 9.2 Standar IndexedDB & Single-Transaction Outbox
1. **Transaksi Asinkron IndexedDB:**
   - Operasi baca/tulis pada S02+ menggunakan transaksi IndexedDB asinkron (`readonly` / `readwrite`) yang menjamin konsistensi atomik lintas store.
2. **Data Lokal & Outbox dalam Satu Transaksi:**
   - Setiap mutasi data bisnis wajib memperbarui store record lokal **dan** menulis/memperbarui antrean *sync outbox* di dalam **satu transaksi IndexedDB `readwrite` yang sama** (*atomic commit or rollback*), sehingga tidak ada perubahan bisnis yang hilang dari antrean sync maupun entri outbox tanpa perubahan data nyata.

### 9.3 Rancangan Skema Supabase, Server-Side Revision Control, & RLS S02+

Desain menggunakan model **Hybrid JSONB + Metadata Relasional + Monotonic Server Change Cursor**:

```sql
-- RANCANGAN S02+ SAJA (TIDAK DIEKSEKUSI PADA S01 / S01.1)

-- 1. Satu workspace privat per akun guru
create table if not exists public.pjok_workspaces (
  id uuid primary key default gen_random_uuid(),
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  active_academic_year_id text,
  active_semester_id text,
  schema_version integer not null default 8,
  current_server_seq bigint not null default 0,
  updated_at timestamptz not null default now(),
  unique (owner_user_id)
);

-- 2. Penyimpanan tingkat record untuk ke-18 koleksi bisnis dengan cursor & revisi server
create table if not exists public.pjok_records (
  workspace_id uuid not null references public.pjok_workspaces(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  collection_name text not null,
  record_id text not null,
  logical_key text,
  payload jsonb not null,
  server_revision bigint not null default 1,
  server_change_seq bigint generated always as identity,
  client_updated_at timestamptz not null,
  server_updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (workspace_id, collection_name, record_id)
);

-- Indeks cursor perubahan server yang konsisten untuk delta pull per workspace
create index if not exists idx_pjok_records_cursor
  on public.pjok_records (workspace_id, server_change_seq);

create index if not exists idx_pjok_records_logical_key
  on public.pjok_records (workspace_id, collection_name, logical_key)
  where logical_key is not null and deleted_at is null;

-- 3. Row Level Security (memverifikasi kepemilikan record DAN kepemilikan workspace)
alter table public.pjok_workspaces enable row level security;
alter table public.pjok_records enable row level security;

create policy "Teacher manages own workspace"
  on public.pjok_workspaces
  for all
  using (auth.uid() = owner_user_id)
  with check (auth.uid() = owner_user_id);

create policy "Teacher manages own records and workspace"
  on public.pjok_records
  for all
  using (
    auth.uid() = owner_user_id
    and exists (
      select 1
      from public.pjok_workspaces w
      where w.id = workspace_id
        and w.owner_user_id = auth.uid()
    )
  )
  with check (
    auth.uid() = owner_user_id
    and exists (
      select 1
      from public.pjok_workspaces w
      where w.id = workspace_id
        and w.owner_user_id = auth.uid()
    )
  );

-- 4. Private Storage Bucket untuk Foto Siswa (S02+ opsional)
-- Bucket: 'pjok-student-media' (public = false)
-- Path pattern: '<owner_user_id>/<workspace_id>/students/<student_id>.webp'
```

### 9.4 Aturan Sinkronisasi, Konflik, & Cursor (S02+)
1. **Server-Side Revision Control Tanpa Last Write Wins (LWW) Otomatis:**
   - Mutasi push ke server wajib menyertakan `expected_server_revision` (misalnya via RPC/conditional update `WHERE server_revision = expected_server_revision`).
   - **Dilarang menggunakan Last Write Wins (LWW) otomatis** berdasarkan jam klien (*client timestamp*) untuk menimpa perubahan perangkat lain secara diam-diam.
   - Apabila `server_revision` di server telah melampaui `expected_server_revision` yang dikirim klien, server wajib menolak penulisan dan mengembalikan payload konflik beserta revisi server terbaru untuk penyelesaian eksplisit (*conflict resolution*) tanpa kehilangan data.
2. **Cursor Perubahan Server yang Konsisten:**
   - Klien menyinkronkan perubahan masuk (*delta pull*) menggunakan `server_change_seq` yang naik secara monotonik dan diberikan oleh server (`WHERE server_change_seq > last_pulled_seq ORDER BY server_change_seq ASC`), bukan `client_updated_at` maupun `updated_at` non-unik yang rentan terlewat akibat *clock skew* atau transaksi konkuren.
3. **Tombstone Precedence:**
   - Penghapusan siswa/kelas menghasilkan tombstone `deleted_at` dan menaikkan `server_revision` serta `server_change_seq` pada `pjok_records` untuk record utama dan anak terdampak *cascade delete*, mencegah data terhapus bangkit kembali (*zombie resurrection*) dari perangkat lain yang sempat offline.
4. **Konektivitas Eksplisit:**
   - Operasi AI (Gemini) dan Sinkronisasi/Auth (Supabase) berjalan hanya saat online dan gagal secara aman (*graceful degradation*) tanpa memengaruhi kelancaran asesmen lokal offline.

---

## 10. Kesiapan Menuju S02

Setelah S01.1 selesai:
- **Storage Gateway** membedakan status `empty`, `storage_unavailable`, `corrupt`, dan `unsupported_version`; memblokir penulisan kembali state hasil kegagalan baca; menolak revisi basi (`0`, hilang, atau tidak cocok) pada data existing; memverifikasi snapshot dan rollback melalui read-back; serta melindungi perubahan terbaru dari tab lain saat rollback.
- **Change Detection** memvalidasi keunikan dan keabsahan ID record pada seluruh 18 koleksi sebelum membentuk `Map` atau delta, serta menghentikan pembentukan delta tanpa menghapus record apabila terjadi duplikasi atau ketidaksahan identitas.
- **Standar Arsitektur S02+** mengunci batas isolasi multi-akun berbasis `auth.uid()`, transaksi tunggal IndexedDB + outbox, RLS kepemilikan record + workspace, cursor perubahan server monotonik, dan kontrol revisi sisi server tanpa LWW otomatis.
