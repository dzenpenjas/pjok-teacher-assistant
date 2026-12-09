# Panduan owner: menerapkan S04 di Supabase SQL Editor

Panduan ini **tidak memberi izin untuk menerapkan migrasi ke production**. Jangan menjalankan SQL sebelum owner menyetujui project target secara eksplisit. Perubahan ini belum diterapkan ke project Supabase mana pun.

## 1. Persiapan dan pemeriksaan target

1. Tinjau `PJOK_SUPABASE_DATABASE_S04.md`, file migrasi `supabase/migrations/20261209000000_s04_private_workspace_sync.sql`, dan seluruh tes di `supabase/tests/`.
2. Mulai dari project Supabase lokal/disposable. Workflow `.github/workflows/supabase-sql-tests.yml` memakai Supabase CLI 3.5.0 dan konfigurasi lokal `supabase/config.toml`, menerapkan migrasi dari awal, menjalankan tes SQL, dan menghentikan stack setelah selesai. Jangan gunakan akun guru atau data bisnis asli.
3. Jika owner kemudian menyetujui project hosted tertentu, cocokkan nama project, project ref, dan organisasi pada Dashboard sebelum membuka SQL Editor. Simpan backup terverifikasi dan gunakan jendela perubahan yang disetujui.
4. Jangan menaruh `service_role` key, password, token, data siswa, ataupun kredensial project dalam repository atau percakapan. Jangan menjalankan migrasi ke project production tanpa persetujuan owner yang eksplisit.

## 2. Menerapkan migrasi

1. Buka **SQL Editor** pada project yang telah diverifikasi.
2. Salin seluruh isi file migrasi S04 tanpa mengubahnya dan jalankan sebagai satu skrip.
3. Hentikan proses jika ada error, peringatan perubahan skema tak terduga, atau tabel bernama sama dengan definisi yang berbeda. Jangan mengatasi konflik dengan menghapus tabel atau data.
4. Pastikan tabel `pjok_workspaces`, `pjok_records`, `pjok_applied_operations`, `pjok_mutation_groups`, dan `pjok_change_feed` tersedia. Pastikan RLS aktif dan dipaksa pada semuanya.

Migrasi hanya menyiapkan schema/RPC; migrasi tidak membuat workspace guru, mengunggah data, membuat bucket foto, atau mengaktifkan sinkronisasi otomatis.

## 3. Pemeriksaan hak akses

Jalankan pemeriksaan berikut pada project disposable setelah migrasi:

```sql
select c.relname, c.relrowsecurity, c.relforcerowsecurity
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname in (
    'pjok_workspaces', 'pjok_records',
    'pjok_applied_operations', 'pjok_mutation_groups', 'pjok_change_feed'
  )
order by c.relname;

select c.relname,
  has_table_privilege('anon', c.oid, 'SELECT') as anon_can_read,
  has_table_privilege('authenticated', c.oid, 'INSERT') as client_can_insert,
  has_table_privilege('authenticated', c.oid, 'UPDATE') as client_can_update,
  has_table_privilege('authenticated', c.oid, 'DELETE') as client_can_delete
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname in (
    'pjok_workspaces', 'pjok_records',
    'pjok_applied_operations', 'pjok_mutation_groups', 'pjok_change_feed'
  )
order by c.relname;

select has_function_privilege(
  'anon', 'public.pjok_initialize_workspace()', 'EXECUTE'
) as anon_can_initialize;
```

Nilai `relrowsecurity` dan `relforcerowsecurity` harus `true`; seluruh hasil `*_can_*` harus `false`. Fungsi publik seharusnya hanya dapat dijalankan oleh role `authenticated`.

## 4. Tes SQL sintetik

Jalankan workflow SQL pada database lokal disposable (atau jalankan perintah yang sama secara lokal jika Docker, Supabase CLI, dan `psql` tersedia). `supabase/tests/s04_supabase_security.sql` membuat dua user sintetik, mengatur klaim JWT test, lalu me-rollback seluruh transaksi. Skrip mencakup isolasi akun, seluruh tabel RLS, akses anonim dan write langsung, integritas upload awal termasuk duplikasi ID dan record invalid di akhir snapshot, idempotensi/atomicity kelompok mutasi, conflict revisi, tombstone dan restore eksplisit, batas feed saat satu kelompok melintasi halaman, foto inline, dan field sensitif.

Tes concurrency dijalankan oleh `supabase/tests/s04_cursor_concurrency_ci.sh`: ia menyiapkan workspace sintetik, menahan lock di koneksi A, memulai koneksi B independen, lalu memastikan kedua transaksi menghasilkan cursor berurutan dan tidak ada perubahan yang hilang atau terduplikasi. Skrip menghapus user sintetik setelah tes. Jalankan hanya pada Supabase lokal disposable.

Jika migration, SQL contract, atau concurrency check gagal, jangan jalankan ke project hosted dan jangan menghapus objek untuk memaksa lulus. Simpan error dan tinjau ulang migrasi terlebih dahulu. Pada lingkungan saat ini, tes PostgreSQL belum dijalankan secara lokal; gunakan hasil Actions yang sebenarnya sebagai bukti, bukan asumsi.

## 5. Batas setelah penerapan

S04 tidak menambahkan client sync. Jangan memanggil RPC dengan data guru sampai alur consent legacy, proyeksi payload tanpa foto inline, pemetaan revisi server, resolusi konflik, retry/ack outbox, dan uji lintas akun pada client selesai. Jangan membuat public bucket atau mengunggah media. Rollback dengan `DROP TABLE` dapat menghapus data cloud; perubahan balik memerlukan migrasi terpisah yang ditinjau owner.
