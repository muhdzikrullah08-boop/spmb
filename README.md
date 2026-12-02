# SPMB Ponpes Abu Hurairah - Cloudflare Pages

Frontend statis (`public/`) + backend Pages Functions (`functions/api/[[path]].js`).
Database tetap Google Spreadsheet, diakses lewat Google Sheets API.

## 1. Service account Google (sekali saja)
1. console.cloud.google.com > buat project > aktifkan **Google Sheets API**.
2. IAM & Admin > Service Accounts > Create > buka akun > Keys > Add key > JSON. Simpan file JSON.
3. Buka spreadsheet SPMB yang lama (sheet Akun, Order, Log, Data, Foto), klik **Share**, tambahkan `client_email` dari JSON sebagai **Editor**.
4. ID spreadsheet = bagian antara `/d/` dan `/edit` pada URL.

## 2. Salin PEPPER dari Apps Script lama
Apps Script > Project Settings > Script Properties > salin nilai `PEPPER`.
Tanpa nilai yang sama, password akun yang sudah ada tidak bisa dipakai masuk.

## 3. Deploy
```
npm i -g wrangler
wrangler login
wrangler pages project create spmb-abuhurairah --production-branch main
wrangler pages deploy public --project-name spmb-abuhurairah
```
(Atau hubungkan repo GitHub ini di dashboard Cloudflare: build command kosong, output directory `public`.)

## 4. Variables and Secrets (Pages > Settings)
| Nama | Isi |
|---|---|
| SPREADSHEET_ID | ID spreadsheet |
| GOOGLE_SERVICE_ACCOUNT_EMAIL | `client_email` dari JSON |
| GOOGLE_PRIVATE_KEY | `private_key` dari JSON (seluruhnya, boleh dengan `\n`) |
| PEPPER | dari Script Properties lama |
| TOKEN_SECRET | string acak panjang (mis. `openssl rand -hex 32`) |
| DOKU_ENV | `production` atau `sandbox` |
| DOKU_CLIENT_ID / DOKU_SECRET_KEY | kunci DOKU sesuai ENV |
| DEBUG | `true` (opsional, tampilkan error asli) |

Buat sebagai **Secret** untuk PEPPER, TOKEN_SECRET, GOOGLE_PRIVATE_KEY, DOKU_SECRET_KEY.
Opsional: buat KV namespace dan bind dengan nama `KV` agar batas 5x salah password aktif.

## 5. DOKU
Di dashboard DOKU ganti Notification URL ke `https://NAMA.pages.dev/api/doku-notify`.
Callback pembayaran otomatis memakai domain Pages Anda.

## Perbedaan dengan versi Apps Script
- Pas foto disimpan sebagai teks di sheet `Foto` (Drive tidak dipakai; service account tidak punya kuota Drive). Foto lama yang berisi ID Drive tidak akan tampil.
- Sesi memakai token bertanda tangan (tanpa penyimpanan). Logout menghapus token di browser saja.
- Nomor pendaftaran diambil dari nomor terbesar di sheet Akun + 1. Dua pendaftaran di detik yang sama sangat jarang bisa menghasilkan nomor kembar.
- Batas Sheets API: 300 baca/menit/project. Cukup untuk ratusan pendaftar, bukan lonjakan ribuan sekaligus.
