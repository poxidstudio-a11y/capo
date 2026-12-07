# Capo v2 — Aplikasi Android & iOS

Aplikasi keuangan Ponta & Caca. Port dari `../00 mentahan lama/index.html` + `code.gs`, dibungkus Capacitor,
data disinkronkan ke Google Sheet **"Capo Satan"** (folder Drive *APK CAPO SATAN*) lewat API Apps Script.

```
HP (Capacitor WebView)  ──POST JSON + token──>  Apps Script Web App (gas/Code.gs)  ──>  Google Sheet "Capo Satan"
  localStorage + antrean offline
```

## 0. Unduh & pasang aplikasi

| Platform | Cara |
|---|---|
| **Android** | Buka [Releases](https://github.com/poxidstudio-a11y/capo/releases/latest) di HP → unduh `Capo-2.0.x.apk` → buka → izinkan *instal dari sumber tidak dikenal*. Versi baru dipasang menimpa yang lama (data tetap). |
| **Windows** | Dari Releases unduh `Capo-Setup-2.0.x.exe` → jalankan. Bila muncul "Windows protected your PC": *More info → Run anyway* (installer tidak bersertifikat code-signing). |
| **Web / Mac / laptop lain** | Buka https://poxidstudio-a11y.github.io/capo/ di Chrome/Edge → ikon *Install* di address bar. Di iPhone: Safari → Bagikan → *Add to Home Screen*. |

Setiap perangkat: **Settings → Koneksi Google Sheet** → isi URL Web App + token (sekali per perangkat).

### Rilis versi baru (otomatis)

Setiap `git push` ke `main` menjalankan [workflow](.github/workflows/build.yml): tes backend → build web → APK + installer .exe → GitHub Release `v2.0.<nomor build>` → web app di GitHub Pages.

- Kunci tanda tangan APK disimpan di `../kunci-android/` (**di luar repo**, jangan sampai hilang: tanpa kunci yang sama, APK baru tidak bisa menimpa yang lama). Diunggah ke GitHub Secrets sekali dengan `scripts/upload-secrets.ps1`. Tanpa secret, workflow membuat APK *debug*.
- Repo ini **publik**: jangan menaruh token, URL Web App, atau ID spreadsheet di kode. ID spreadsheet disimpan `setup` di Script Properties (`SHEET_ID`).

## 1. Pasang backend (sekali saja, ±5 menit)

1. Buka spreadsheet "Capo Satan" → menu **Ekstensi → Apps Script**.
2. Hapus isi `Code.gs` bawaan, tempel seluruh isi [gas/Code.gs](gas/Code.gs), lalu **Simpan**.
3. Di toolbar pilih fungsi **`setup`** → **Jalankan** → izinkan akses akun Google.
   `setup` membuat lembar data, mengisi data awal, lalu merapikan tampilan dan membuat lembar laporan (lihat bagian *Isi spreadsheet*).
4. Buka **Log eksekusi**, salin baris `TOKEN aplikasi Capo: ...`. Simpan token ini, karena siapa pun yang punya URL + token bisa membaca dan mengubah data.
5. **Terapkan → Deployment baru** → jenis **Aplikasi web**:
   - *Jalankan sebagai*: **Saya**
   - *Yang memiliki akses*: **Siapa saja** (wajib agar aplikasi HP bisa memanggil tanpa login Google; data tetap dilindungi token)
6. Salin **URL aplikasi web** (berakhiran `/exec`). Buka URL itu di browser; seharusnya muncul `{"ok":true,"app":"capo","version":2}`.
7. Di aplikasi: **Settings → Koneksi Google Sheet** → isi URL + token → **Simpan & Tes Koneksi**.

> Kalau `Code.gs` diubah nanti: **Terapkan → Kelola deployment → Edit (ikon pensil) → Versi: Versi baru → Terapkan**.
> Jangan membuat "Deployment baru" lagi, karena URL-nya akan berubah.

### Pindahkan data dari Capo versi lama

1. Tempel `gas/Code.gs` terbaru ke Apps Script spreadsheet "Capo Satan" → **Simpan**.
2. Muat ulang spreadsheet "Capo Satan" → menu **Capo → Impor data dari Capo lama…**
3. Tempel link spreadsheet lama → **OK** → **Ya**. (Pertama kali, Google meminta izin membuka spreadsheet lain.)
4. Muncul ringkasan jumlah data & saldo dompet. Cocokkan saldo dengan aplikasi lama.
5. Di aplikasi: **Settings → Sinkron Sekarang** (atau buka ulang aplikasi).

Catatan: saldo dompet lama dikonversi menjadi saldo awal (saldo lama − efek transaksi lama) sehingga saldo tampil sama; "current" tabungan menjadi dana awal; kategori & nama dompet yang sudah ada di database baru tidak diubah (persentase baru tetap), hanya kategori yang belum ada yang ditambahkan; target tabungan dengan nama sama digabung (dana lama jadi saldo awalnya). Impor aman diulang (upsert per id), tapi transaksi hasil impor yang dikoreksi di aplikasi baru akan ditimpa lagi oleh versi lama bila impor diulang. Spreadsheet lama tidak diubah.

## 2. Kembangkan & uji di PC (tanpa Google)

```powershell
npm install
npm run mock     # server tiruan yang menjalankan gas/Code.gs asli — http://localhost:8787/exec, token: test-token
npm run dev      # aplikasi di http://localhost:5173
npm run test:gas # 14 tes backend
cd desktop && npm install && npm start   # coba versi desktop (setelah npm run build)
```

## Isi spreadsheet "Capo Satan"

Urutan tab setelah `setup`:

| Tab | Isi | Diedit? |
|---|---|---|
| **Ringkasan** | Pilih bulan & tahun (sel kuning) → pemasukan, gaji, pengeluaran, selisih; saldo tiap dompet; anggaran per kategori (jatah, terpakai, sisa, % — kuning ≥80%, merah ≥100%); progres target tabungan; per orang; **cek item** (ketik mis. "bensin" → berapa kali & total bulan itu); 20 item paling sering dibeli | Hanya sel kuning |
| **Transaksi Lengkap** | Semua transaksi dengan nama kategori & dompet (bukan ID), terbaru di atas, berwarna per jenis, ada filter | Tidak (rumus) |
| **Rekap Bulanan** | 12 bulan dalam satu tahun: pemasukan, gaji, pengeluaran, selisih, jumlah transaksi + grafik | Hanya sel kuning |
| **Panduan** | Arti tiap lembar, kode, dan aturan edit | Tidak |
| **Data_Transaksi, Data_Kategori, Data_Dompet, Data_Tabungan, Data_Setoran, Data_Tagihan, Data_Wishlist** | Database aplikasi. Judul gelap, format Rupiah, dropdown, arti kolom muncul saat kursor di atas judul | Boleh koreksi nilai; jangan ubah kolom `id`, judul kolom, atau nama lembar |

- Lembar laporan dilindungi **mode peringatan** (masih bisa diedit, tapi Sheets memperingatkan dulu).
- Menu **Capo** (muncul setelah spreadsheet dibuka ulang): *Rapikan tampilan & perbarui laporan* membangun ulang semua laporan; *Tampilkan token aplikasi*.
- Boleh menambah kolom sendiri di **kanan** kolom terakhir lembar Data_*: aplikasi hanya menulis sampai kolom skemanya.
- Batas blok Ringkasan: 20 dompet, 30 kategori pengeluaran, 20 target tabungan. Lebih dari itu, blok terpotong (rumus menampilkan #REF!).
- Lembar laporan dibuat ulang setiap kali menu "Rapikan" dijalankan. Isian/format tambahan Anda di lembar laporan akan hilang; tambahan di lembar Data_* tidak.

## 3. Build Android (APK / AAB)

Belum bisa dari PC ini: Android SDK belum terpasang dan Java yang ada versi 8 (perlu JDK 21).

1. Pasang **Android Studio** (sudah termasuk JDK 21 & Android SDK).
2. `npm run sync` (build web + salin ke proyek native)
3. `npx cap open android` → tunggu Gradle selesai → **Run** ke HP (USB debugging) atau
   **Build → Generate Signed App Bundle / APK**. Simpan file keystore baik-baik; tanpa keystore itu aplikasi tidak bisa di-update di Play Store.

## 4. Build iOS

Butuh **Mac + Xcode** (tidak bisa dari Windows). Alternatif tanpa Mac: layanan build cloud (Codemagic, Ionic Appflow).
Untuk memasang ke iPhone diperlukan **Apple Developer Program** (USD 99/tahun) → TestFlight.

1. Salin folder ini ke Mac, `npm install && npm run sync`
2. `npx cap open ios` → pilih Team di *Signing & Capabilities* → Run / Archive.

## Struktur

| Path | Isi |
|---|---|
| `gas/Code.gs` | Backend API Apps Script + tata letak spreadsheet & lembar laporan (ditempel ke editor Apps Script, bukan dibundel ke aplikasi) |
| `index.html` | Tampilan (dari versi lama; CDN diganti aset lokal, menu Pengaturan diganti form koneksi) |
| `src/app.js` | Logika aplikasi (dari versi lama, diadaptasi) |
| `src/sync.js` | Antrean offline, diff per baris, kirim/tarik ke server |
| `src/native.js` | Simpan PDF via lembar Bagikan, deteksi aplikasi kembali aktif |
| `mock/` | Simulator Apps Script + tes + server tiruan |
| `desktop/` | Pembungkus Electron untuk installer Windows |
| `public/` | Logo, avatar, ikon, manifest & service worker PWA |
| `.github/workflows/` | Build & rilis otomatis |
| `android/`, `ios/` | Proyek native hasil Capacitor (`npm run sync` setelah mengubah kode web) |

## Apa yang berubah dari versi lama

- **Simpan per baris**, bukan "hapus semua sheet lalu tulis ulang". Dua HP tidak lagi saling menghapus data.
- **Saldo dompet dihitung** dari saldo awal (`Wallets.initialBalance`) + transaksi. **Isi tabungan dihitung** dari dana awal (`Savings.initial`) + baris `SavingsDeposits`. Edit dompet = isi *saldo saat ini*; saldo awal dikoreksi otomatis.
- **Sisa bulan lalu yang sudah dipindah** sekarang tersimpan di sheet (`SavingsDeposits.rolloverPeriod`), tidak hanya di satu HP.
- **Bisa offline**: perubahan masuk antrean dan dikirim saat online. Data ditarik ulang saat aplikasi dibuka, kembali aktif, dan tiap 60 detik.
- Tanggal default memakai zona waktu HP (dulu UTC, sehingga transaksi pukul 00.00–07.00 WIB tercatat di tanggal kemarin).
- Kolom tanggal di sheet berformat teks, dan teks catatan diawali `=`/`+`/`-`/`@` tidak dijalankan sebagai rumus.
- Kategori punya **pilar** eksplisit (kolom `pillar`). Tebakan dari nama hanya cadangan.
- Label "Ponta (20%)" dan peringatan "Tabungan 25%" mengikuti persentase yang diatur.
- Tailwind, Chart.js, jsPDF, dan font Inter dibundel lokal, jadi tetap tampil saat offline.
- **Layar masuk** (Ponta / Caca, tanpa kata sandi) setiap aplikasi dibuka **dan setiap kembali ke aplikasi** (kecuali kembali dari lembar Bagikan PDF). Form yang sedang diisi tidak hilang. Ganti pengguna juga bisa lewat tombol nama di kanan atas.
- **Form catat transaksi** berurutan: 1. Label Orang → 2. Jenis, Tanggal, Kategori, Dompet → 3. Nominal & Keterangan. Memilih orang mengisi kategori miliknya; memilih kategori tidak lagi mengganti orang.
- **Cek Item Bulanan** (tab Transaksi): berapa kali item dibeli bulan itu, total, rata-rata, per orang, dan perbandingan bulan lalu. Form catat menampilkan "sudah N kali bulan ini" dan saran keterangan dari riwayat.

- **Logo & avatar**: logo di `public/img/logo.png`, avatar `public/img/ponta.webp` & `caca.webp`. Ikon & splash Android/iOS dibuat dari `assets/` dengan `npx capacitor-assets generate --android --ios` (jalankan ulang bila logo diganti).

## Batasan yang masih ada

- Dua HP yang mengubah **baris yang sama** hampir bersamaan: yang terakhir sampai di server yang menang.
- Menghapus target tabungan tidak menghapus riwayat setorannya (riwayat tetap dihitung sebagai "sisa bulan lalu yang sudah dipindah").
- Tombol "realisasikan" di Jadwal Tagihan selalu memotong dompet pertama (perilaku lama, belum diubah).
- Apps Script lambat (±1–3 detik per panggilan) dan punya kuota harian. Untuk 2 pengguna kuota ini tidak akan tercapai.

