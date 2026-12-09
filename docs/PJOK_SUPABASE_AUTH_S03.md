# S03 Autentikasi dan isolasi akun

Aplikasi statis memuat Supabase JS 2.120.0 dari `vendor/`. Aplikasi memakai Supabase Auth untuk login email dan kata sandi, pemulihan kata sandi dengan PKCE, dan refresh token. Workspace bisnis menggunakan `supabase:<auth.uid()>` di IndexedDB. Supabase menerima permintaan autentikasi saja pada tahap ini.

## Konfigurasi owner

1. Isi `src/config/supabase.js` dengan URL HTTPS project hosted Supabase dan publishable key yang diawali `sb_publishable_`.
2. Aktifkan provider email dan kata sandi pada project itu, nonaktifkan registrasi publik, lalu siapkan dua akun guru melalui dashboard Supabase.
3. Atur Site URL ke URL aplikasi dan izinkan URL pemulihan persis di subpath GitHub Pages, termasuk `?recovery=1`. Gunakan konfigurasi email produksi project dan uji kiriman email.
4. Uji masuk, pemulihan kata sandi, keluar saat offline, dan pemisahan kedua akun pada project sesungguhnya. PKCE memakai verifier dari browser dan origin yang memulai pemulihan. Untuk Capacitor atau Electron, mulai dan selesaikan pemulihan melalui aplikasi web pada browser yang sama. Deep link ke runtime native belum dikonfigurasi.

Tanpa URL dan key, aplikasi menampilkan status konfigurasi belum lengkap di Pengaturan dan mempertahankan akses mode lokal ke workspace pra-login yang belum diklaim. Saat Auth dikonfigurasi, aplikasi menunggu otorisasi sebelum membuka read model bisnis. Referensi [Supabase password-based auth](https://supabase.com/docs/guides/auth/passwords) dan [Supabase PKCE](https://supabase.com/docs/guides/auth/sessions/pkce-flow).

## Kebijakan akses lokal

Login pertama memerlukan respons Supabase. Startup online memeriksa identitas melalui `getUser()`. SDK menyimpan dan memperbarui sesi Supabase secara terpisah dari state V8. Saat perangkat offline atau layanan mengalami kegagalan jaringan sementara, aplikasi dapat membuka workspace akun yang telah diverifikasi dalam tujuh hari terakhir dan belum logout. Izin akses ini hanya untuk IndexedDB perangkat tersebut. Penolakan sesi oleh Supabase mengakhiri izin lokal. Aplikasi memeriksa ulang saat koneksi kembali, saat jendela fokus, dan secara berkala ketika workspace aktif.

Keluar mengosongkan read model, modal, pilihan, dan cache laporan, membatalkan permintaan AI dan transaksi lokal yang masih dapat dibatalkan, serta segera mencabut izin lokal. Callback hasil lama membawa referensi sesi dan workspace asal sehingga tidak dapat memublikasikan data atau menyimpan ke akun berikutnya. Keluar offline membersihkan sesi SDK lokal. Pencabutan refresh token di server bergantung pada koneksi. Perubahan izin di tab lain mengunci tab lama. Muat ulang tab bila ingin memulihkan akun yang aktif pada origin tersebut.

## Klaim dan cadangan

Setelah login, akun dengan workspace kosong dapat memilih menghubungkan data pra-login atau melanjutkan tanpa impor. Ringkasan hanya memuat jumlah record. Claim memverifikasi revisi sumber, memeriksa workspace tujuan, menyalin state dan snapshot dengan ID dan relasi asli, memindahkan kepemilikan operasi outbox tanpa membuat ulang ID operasi, dan menetapkan marker pemilik dalam satu transaksi. Workspace asal dan snapshot recovery tetap ada. Setelah claim berhasil, workspace pra-login terkunci untuk penulisan dan akun lain tidak dapat mengklaimnya. Ekspor, restore, dan metadata cadangan mengikuti workspace aktif.

## Batas keamanan dan pengujian

Workspace akun terpisah dalam aplikasi, tetapi masih berada di origin dan profil browser yang sama. Pengguna yang memiliki akses ke DevTools, profil browser, perangkat, atau kode aplikasi yang berjalan pada origin yang sama dapat menginspeksi IndexedDB dan penyimpanan autentikasi. Pada perangkat bersama, gunakan profil OS atau browser terpisah dan logout sebelum menyerahkan perangkat. Isolasi server, RLS, dan sinkronisasi bisnis berada di tahap berikutnya.

Service worker v61 memuat SDK dan modul akun secara lokal serta melewati endpoint dan redirect autentikasi. Pengujian otomatis memakai mock Supabase dan fake IndexedDB. Pengujian project Supabase nyata belum dilakukan.
