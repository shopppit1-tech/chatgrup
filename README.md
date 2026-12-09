# Ruang Chat

Web app chat grup lewat link, seperti grup Telegram: buat grup, bagikan link,
yang membuka langsung masuk — cukup isi nama, tanpa login.

## Cara pakai
1. Buka aplikasinya, isi nama kamu.
2. Isi nama grup, ketuk **Buat Grup & Dapat Link**.
3. Ketuk tombol 🔗 di kanan atas untuk menyalin/membagikan link grup.
4. Siapa pun yang membuka link itu langsung masuk grup (isi nama dulu bila baru pertama kali).

## Fitur
- Chat real-time, riwayat tersimpan (200 pesan terakhir dimuat)
- Nama pengirim berwarna, jam, centang dua untuk pesan sendiri
- Jumlah online + indikator "sedang mengetik…"
- Nama tersimpan di browser, tampilan full layar HP

## Teknologi
- Static HTML/CSS/JS di GitHub Pages
- Firebase Realtime Database + Anonymous Auth
- Aturan keamanan: `database.rules.json` (hanya pengguna anonim
  terautentikasi; validasi panjang nama/grup/pesan; pesan tidak bisa diubah)

## Pasang domain sendiri nanti
Tambahkan file `CNAME` berisi domain (mis. `chat.contoh.com`) dan arahkan
DNS CNAME domain itu ke `shopppit1-tech.github.io`, lalu aktifkan
"Enforce HTTPS" di Settings > Pages repo ini.
