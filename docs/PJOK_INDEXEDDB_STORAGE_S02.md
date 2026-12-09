# S02 IndexedDB dan persistent outbox

Aplikasi web, PWA, dan Capacitor menunggu IndexedDB sebelum merender data bisnis V8. Database `pjok_teacher_assistant_db` versi 2 menyimpan empat object store.

| Store | Isi |
| --- | --- |
| `workspaces` | State V8 dan revisi terakhir per workspace. |
| `metadata` | Status migrasi terverifikasi, revisi, referensi baseline, dan penanda kebutuhan unggah awal. |
| `outbox` | Operasi pending per workspace dan kelompok mutasi, termasuk perubahan konteks akademik dan tombstone. |
| `recovery` | Baseline awal dan snapshot terverifikasi sebelum pemulihan terakhir. |

Workspace `default-workspace` menampung data pra-login. Gateway menerima namespace eksplisit untuk workspace independen. Setiap perubahan memperoleh revisi lokal dan setiap entri memperoleh ID operasi unik. Filter workspace diterapkan saat membaca antrean. Perangkat ini hanya menyimpan antrean lokal. S03 dapat menggunakan baseline dan revisinya sebagai titik awal pengunggahan penuh, kemudian melanjutkan dari outbox.

## Migrasi dan startup

Gateway memeriksa marker dalam transaksi, lalu membaca `pjokTeacherAssistant.state` untuk workspace pra-login yang belum diinisialisasi. Payload diperiksa untuk versi, bentuk koleksi, ID, dan invarian. Versi lama naik melalui normalisasi skema yang sudah ada. Data V8 mempertahankan isi 18 koleksi dan konteks akademik, termasuk referensi yang sudah tersimpan. Gateway memisahkan kredensial dan cache perangkat dari state bisnis.

Transaksi menulis dan membaca ulang snapshot baseline, lalu menulis dan membaca ulang workspace secara menyeluruh sebelum mencatat marker. Pembatalan transaksi menggagalkan seluruh migrasi. Startup berikutnya menggunakan marker dan revisi IndexedDB. Salinan asli tetap tersedia di LocalStorage sebagai cadangan pemulihan. Apabila startup gagal, pengguna dapat memuat ulang atau mengunduh data mentah lama bila tersedia. Salinan lama mencerminkan kondisi saat migrasi. Gunakan ekspor JSON untuk menyimpan perubahan yang dibuat sesudahnya.

## Mutasi, UI, dan backup

Repository dan pengelola sesi menjalankan perintah sinkron terhadap draf yang berasal dari pembacaan terbaru di dalam transaksi IndexedDB. Pembacaan untuk tampilan memakai state dalam memori yang diperbarui setelah transaksi selesai. Transaksi baca-tulis IndexedDB menyerialkan penulisan lintas tab, termasuk perubahan majemuk seperti penghapusan berantai dan pembuatan sesi asesmen bersama penyimpanan nilai pertama. Gateway menyimpan state yang sudah diverifikasi, revisi, dan perubahan substantif dari `change-detection.js` dalam transaksi yang sama. Navigasi dan pointer UI tidak menambah antrean. Form dan auto-next asesmen menunggu konfirmasi penyimpanan.

Ekspor JSON membaca state terkomit dari IndexedDB. Restore memvalidasi backup V8 dan versi lama, memeriksa revisi ketika konfirmasi terbuka, lalu menyimpan snapshot sebelum restore, state pengganti, dan operasi outbox dalam satu transaksi. Panel Cadangan Data membaca jumlah entri pending workspace dari indeks gabungan workspace dan status. Form edit mengirim field yang berubah beserta nilai awalnya, sehingga konflik pada field yang sama dibatalkan tanpa menimpa data terbaru.

## Verifikasi

Service worker v60 mencakup seluruh modul storage dan backup yang dipakai untuk startup offline. Pengujian regresi menargetkan transaksi IndexedDB melalui `fake-indexeddb`, termasuk injeksi pembatalan transaksi dan jalur penyimpanan aplikasi dengan DOM tiruan. GitHub Actions menjalankan pengujian resmi. Verifikasi perangkat fisik tetap diperlukan untuk iPhone, Capacitor Android, dan penggunaan Electron. Kapasitas dan retensi IndexedDB ditentukan oleh browser dan sistem operasi.
