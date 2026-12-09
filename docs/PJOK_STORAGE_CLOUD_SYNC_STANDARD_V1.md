# PJOK Storage & Cloud Sync Standard V1

Status: **Ditetapkan (Tahap S01 — Fondasi Penyimpanan Lokal & Kesiapan Sinkronisasi)**  
Baseline Aplikasi: `pjok-teacher-assistant` (Schema V8, Offline-First PWA / Web / Capacitor Android)

> **Catatan Ruang Lingkup S01:** Dokumen ini menetapkan standar arsitektur penyimpanan lokal dan rancangan skema sinkronisasi awan (Supabase) untuk tahap berikutnya (**S02+**). Pada tahap **S01**, aplikasi **tidak** mengintegrasikan Supabase SDK, **tidak** mengaktifkan login/auth, dan **tidak** mengganti mesin `localStorage` dengan IndexedDB. Seluruh perubahan S01 berfokus pada pengerasan gateway lokal, integritas data, deteksi perubahan tingkat record, keamanan Service Worker, dan kesiapan batas adaptor.

---

## 1. Prinsip Arsitektur Inti

1. **Offline-First Penuh:** Aplikasi harus berjalan 100% tanpa koneksi internet, tanpa akun login, dan tanpa ketergantungan server.
2. **Satu Akun Guru dengan Ruang Data Privat (S02+):** Ketika sinkronisasi cloud diaktifkan di tahap S02+, setiap guru memiliki ruang data privat terisolasi per `owner_user_id` (dilindungi Row Level Security / RLS). Tidak ada data siswa atau sekolah yang dapat diakses lintas guru.
3. **Satu Sumber Data Lokal yang Authoritative:**
   - UI, layanan sesi, generator rapor, dan modul ekspor hanya membaca/menulis data bisnis melalui **Storage Gateway** (`src/storage/storage.js`) dan **Repository Layer** (`src/repositories/*`).
   - Pada S01, penyimpanan authoritative berada di `window.localStorage` pada kunci tunggal `pjokTeacherAssistant.state` melalui antarmuka **Storage Adapter** sinkron.
   - Pada S02+, Storage Adapter memungkinkan transisi terukur ke **IndexedDB + Persistent Sync Outbox** tanpa mengubah kontrak bisnis repository.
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
| **Token Auth / Sesi Cloud (S02+)** | Dikelola memori / storage SDK terpisah | **TIDAK PERNAH** | **TIDAK PERNAH** | Dilarang keras bocor ke `exportStateAsJson()` |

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

1. **Read-After-Write Verification pada `saveState()` dan `replaceState()`:**
   - Setiap penulisan ke storage wajib membaca kembali string JSON tersimpan, melakukan `JSON.parse`, menormalkan secara deterministik, lalu menjalankan `verifyPersistedIntegrity(candidate, readBack)`.
   - Jika penulisan melempar `QuotaExceededError`, gagal akses `localStorage`, atau gagal verifikasi read-back:
     - `saveState()` mengembalikan state tersimpan terakhir (atau state bersih yang tidak memalsukan mutasi belum tersimpan) dengan `{ success: false, error, staleConflict }`.
     - Gateway **dilarang** memanggil `window.alert()` secara langsung; error wajib diteruskan ke caller/UI untuk ditangani secara aman.
2. **Stale-State & Optimistic Revision Protection:**
   - Setiap state yang dibaca dari storage maupun berhasil disimpan membawa metadata non-destruktif revisi penulisan monoton (`_storageRevision` / `revision` pada hasil return, disimpan pada state atau registry adaptor).
   - Pemanggil yang melakukan read-modify-write dapat menyertakan `{ expectedRevision }` ke `saveState(nextState, { expectedRevision })`.
   - Jika revisi storage aktual sudah lebih baru daripada `expectedRevision`, penulisan ditolak secara eksplisit (`{ success: false, staleConflict: true, error }`) agar snapshot lama (misalnya proses batch latar/state UI basi) tidak menimpa perubahan terbaru secara diam-diam.
3. **Storage Adapter Boundary (Kesiapan IndexedDB S02):**
   - Gateway membungkus akses primitif `getItem`, `setItem`, `removeItem` melalui `getStorageAdapter()` / `setStorageAdapter(adapter)`.
   - Secara default adapter menunjuk ke `window.localStorage` secara aman (tahan terhadap mock parsial tanpa `removeItem`/`clear`).
   - Pada S02, adapter dapat diganti atau dijembatani ke transaksi IndexedDB + outbox tanpa merusak pemanggil sinkron di seluruh repository.
4. **Penulisan Atomik untuk Mutasi Jamak:**
   - Mutasi majemuk (`markAllPresent`, batch `createGrowthRecord`, `loadDefaultActivities`, `batchImportAssessmentPackage`, `deleteCascade` kelas/siswa) wajib membaca state terkini (`loadState()`), membentuk state akhir lengkap di memori, lalu melakukan **satu kali** penulisan atomik ke gateway sehingga tidak terjadi kegagalan parsial (*half-written batch*).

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
2. **Safety Snapshot Wajib Sebelum Migrasi Substantif:**
   - Apabila data lokal menggunakan `schemaVersion < APP_SCHEMA_VERSION` dan aplikasi akan memigrasikannya ke V8, wajib dibuat `safetySnapshot` terlebih dahulu sebelum menyimpan hasil migrasi. Jika penulisan migrasi gagal, snapshot dikembalikan sehingga data lama tetap utuh.
3. **Pelestarian Konflik Invarian:**
   - Fungsi murni `normalizeState()` tetap mempertahankan perilaku invarian deterministiknya untuk transformasi in-memory, namun inspeksi startup (`inspectStateIntegrity()`) mendeteksi apabila data mentah memiliki konflik invarian (misalnya `schools.length > 1`, `teachers.length > 1`, atau >1 sesi berstatus `active`) agar startup **tidak menimpa data mentah secara diam-diam** sebelum guru memeriksa/mengamankan cadangan, serta menampilkan peringatan diagnostik yang jelas.
   - Record dengan properti parsial tidak pernah dihapus otomatis hanya karena opsional field kosong.
4. **Keamanan Backup JSON (`src/storage/backup.js`):**
   - `exportStateAsJson()` mengekspor state bisnis yang disanitasi dari segala properti kredensial/token/kunci AI bila ada.
   - `inspectBackupJson()` mendukung validasi ketat V8 dan kompatibilitas mundur cadangan lama V1–V7, serta menolak V9+ dengan pesan jelas.
   - `importStateFromJson()` selalu melewati `replaceState()` yang membuat `safetySnapshot` terlebih dahulu, melakukan verifikasi integritas mendalam per record (`verifyPersistedIntegrity`), dan otomatis melakukan rollback penuh apabila terjadi kegagalan tulis atau ketidakcocokan read-back.

---

## 7. Standar Deteksi Perubahan Substantif Tingkat Record (`src/storage/change-detection.js`)

Untuk menjadi fondasi **Sync Outbox** di S02 tanpa mengirim data ke mana pun pada S01:

1. Mencakup **seluruh 18 koleksi** di `COLLECTIONS` serta konteks aktif (`activeAcademicYearId`, `activeSemesterId`).
2. Pembandingan berbasis **ID record** (`item.id`), bukan indeks array — sehingga pergeseran urutan array tanpa perubahan isi tidak memicu perubahan palsu.
3. Mengklasifikasikan delta menjadi:
   - `created`: record ada di `nextState` dan tidak ada di `prevState`.
   - `updated`: record ada di kedua state, dengan perbandingan kanonik isi substansial berubah.
   - `deleted`: record ada di `prevState` dan tidak ada di `nextState` (menjadi kandidat *tombstone* pada S02), termasuk ringkasan dampak *cascade delete* pada siswa/kelas.
4. Bidang yang **diabaikan** sebagai perubahan substansial (agar navigasi & sentuhan timestamp tidak memicu sync/backup palsu):
   - Root: `currentScreen`, `activeSessionId`, `session`, `updatedAt`, `_storageRevision`.
   - Tingkat record: `updatedAt` diabaikan apabila tidak ada perubahan bidang konten lain pada record tersebut.
5. `hasSubstantialDataChanged(prevState, nextState)` di `backup.js` selaras dengan deteksi record-level ini.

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

## 9. Rancangan Skema Cloud Supabase (Spesifikasi S02+ — Belum Diimplementasikan di S01)

Desain ini menggunakan model **Hybrid JSONB + Metadata Relasional** agar fleksibel terhadap ke-18 koleksi V8, mendukung *tombstone* untuk penghapusan offline, serta mudah diaudit dan dilindungi RLS:

```sql
-- RANCANGAN S02+ SAJA (TIDAK DIEKSEKUSI PADA S01)

-- 1. Metadata ruang kerja per akun guru
create table if not exists public.pjok_workspaces (
  id uuid primary key default gen_random_uuid(),
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  active_academic_year_id text,
  active_semester_id text,
  schema_version integer not null default 8,
  last_synced_revision bigint not null default 0,
  updated_at timestamptz not null default now(),
  unique (owner_user_id)
);

-- 2. Penyimpanan terpadu tingkat record untuk ke-18 koleksi bisnis
create table if not exists public.pjok_records (
  workspace_id uuid not null references public.pjok_workspaces(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  collection_name text not null,
  record_id text not null,
  logical_key text,
  payload jsonb not null,
  revision bigint not null default 1,
  client_updated_at timestamptz not null,
  server_updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (workspace_id, collection_name, record_id)
);

create index if not exists idx_pjok_records_sync
  on public.pjok_records (workspace_id, server_updated_at, collection_name);

create index if not exists idx_pjok_records_logical_key
  on public.pjok_records (workspace_id, collection_name, logical_key)
  where logical_key is not null and deleted_at is null;

-- 3. Row Level Security (Privat 1 Guru = 1 Ruang Data)
alter table public.pjok_workspaces enable row level security;
alter table public.pjok_records enable row level security;

create policy "Teacher manages own workspace"
  on public.pjok_workspaces
  for all
  using (auth.uid() = owner_user_id)
  with check (auth.uid() = owner_user_id);

create policy "Teacher manages own records"
  on public.pjok_records
  for all
  using (auth.uid() = owner_user_id)
  with check (auth.uid() = owner_user_id);

-- 4. Private Storage Bucket untuk Foto Siswa (S02+ opsional)
-- Bucket: 'pjok-student-media' (public = false)
-- Path pattern: '<owner_user_id>/<workspace_id>/students/<student_id>.webp'
```

### Aturan Resolusi Konflik (Rancangan S02+)
1. **Default LWW + Revision Guard:** Setiap record menyimpan `revision` monotonik lokal dan `client_updated_at` UTC ISO. Server mempertahankan `server_updated_at` otoritatif untuk cursor delta pull.
2. **Tombstone Precedence:** Penghapusan siswa/kelas menghasilkan tombstone `deleted_at` di `pjok_records` dan di seluruh record anak terdampak *cascade delete*, mencegah data terhapus bangkit kembali (*zombie resurrection*) dari perangkat lain yang offline.
3. **Singleton & Active Context Safety:** Konflik singleton (`schools`, `teachers`) atau penunjuk `active_academicYear_id` / `active_semester_id` tidak pernah menghapus record secara diam-diam tanpa log konflik di outbox S02.
4. **Privasi & Retensi Data Siswa:** Data foto siswa dan catatan kesehatan/pertumbuhan disimpan privat di bawah `owner_user_id`, dienkripsi saat transit (TLS) & istirahat (PostgreSQL/Storage encryption), serta dapat diekspor/dihapus tuntas oleh guru pemilik akun.

---

## 10. Kesiapan Menuju S02

Setelah S01 selesai:
- **Storage Gateway** memiliki read-after-write verification, stale revision guard, adapter boundary sinkron, dan migrasi aman dengan safety snapshot.
- **Ke-18 Koleksi** memiliki repository masing-masing (termasuk `studentReports`), ID tahan tabrakan, dan penulisan atomik untuk operasi batch/cascade.
- **Change Detection** siap memproduksi delta per-record (`create`/`update`/`delete`) yang dapat langsung dimasukkan ke *IndexedDB Sync Outbox* pada S02.
- **Service Worker** aman dari kebocoran/caching endpoint eksternal, Gemini, Supabase, maupun auth.
