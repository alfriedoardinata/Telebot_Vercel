import { InlineKeyboard } from "grammy";
import { ADMIN_URL, ADMIN_USERNAME, escapeHtml, formatRupiah } from "./config.js";

export const USER_MENU_COMMANDS = [
  { command: "start", description: "Menu Utama & Dashboard" },
  { command: "katalog", description: "Lihat Katalog & Beli Produk" },
  { command: "topup", description: "Topup Saldo via QRIS" },
  { command: "profil", description: "Cek Profil & Saldo Anda" },
  { command: "riwayat", description: "Riwayat Pesanan & Topup" },
  { command: "voucher", description: "Klaim Kode Voucher / Promo" },
  { command: "garansi", description: "Claim Garansi Produk" },
  { command: "panduan", description: "Panduan Transaksi & Topup" },
  { command: "bantuan", description: `Hubungi Admin (@${ADMIN_USERNAME})` },
];

export const ADMIN_MENU_COMMANDS = [
  ...USER_MENU_COMMANDS,
  { command: "admin", description: "Panel Admin Toko (Khusus Admin)" },
];

export function buildMainMenuInline(admin: boolean): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text("🛍️ Beli Produk", "menu_katalog").primary()
    .text("💰 Topup Saldo", "menu_topup").primary()
    .row()
    .text("👤 Profil & Saldo", "menu_profil").primary()
    .text("📜 Riwayat", "menu_riwayat").primary()
    .row()
    .text("🎟️ Klaim Voucher", "menu_voucher").primary()
    .text("🛡️ Claim Garansi", "menu_garansi").primary()
    .row()
    .text("ℹ️ Panduan", "menu_panduan")
    .text("💬 Hubungi Admin", "menu_admin")
    .row()
    .text("🔄 Segarkan Bot", "menu_start");

  if (admin) {
    kb.row().text("⚙️ Panel Admin", "adm_panel").success();
  }

  return kb;
}

export function buildMainMenuText(firstName: string, balance: number): string {
  return (
    `👋 <b>Selamat Datang di Toko Tumbal Bot, ${escapeHtml(firstName)}!</b>\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `💰 <b>Saldo Anda:</b> <code>${formatRupiah(balance)}</code>\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    "Layanan otomatis 24/7 — cepat, praktis, dan aman.\n\n" +
    "⚡ <b>Keunggulan Sistem:</b>\n" +
    "• Bayar instan pakai <b>Saldo</b> atau <b>QRIS</b>\n" +
    "• Pengiriman berkas <b>.txt</b> langsung otomatis\n" +
    "• Topup saldo cepat via QRIS (semua e-wallet & m-banking)\n" +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    "Silakan pilih menu di bawah atau tekan tombol biru <b>≡ Menu</b> di pojok kiri bawah:"
  );
}

export function buildAdminContactText(userId: number): string {
  return (
    "👨‍💻 <b>LAYANAN BANTUAN & ADMIN</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `📩 <b>Admin Resmi:</b> @${ADMIN_USERNAME}\n` +
    `🆔 <b>ID Telegram Anda:</b> <code>${userId}</code> <i>(Ketuk untuk menyalin)</i>\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    "Hubungi admin untuk:\n" +
    "• Kendala pembayaran / topup saldo\n" +
    "• Klaim garansi atau pemesanan jumlah besar\n\n" +
    "💡 <i>Sertakan ID Telegram Anda di atas agar admin bisa memproses lebih cepat.</i>"
  );
}

export function buildAdminContactKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .url(`💬 Chat Admin (@${ADMIN_USERNAME})`, ADMIN_URL).primary()
    .row()
    .text("🔙 Kembali ke Menu", "menu_start");
}

export function buildPanduanText(): string {
  return (
    "ℹ️ <b>PANDUAN TRANSAKSI & TOPUP</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    "<b>1. Cara Beli Produk:</b>\n" +
    "• Buka <b>🛍️ Katalog Produk</b> → pilih produk & jumlah.\n" +
    "• Pilih bayar pakai <b>💰 Saldo</b> (instan) atau <b>📱 QRIS Langsung</b>.\n" +
    "• Jika pakai QRIS, scan lalu tekan <b>🔄 Cek Pembayaran</b>.\n" +
    "• Produk otomatis langsung terkirim berupa file <b>.txt</b>!\n\n" +
    "<b>2. Cara Topup Saldo:</b>\n" +
    "• Buka <b>💰 Topup Saldo</b> → pilih nominal atau ketik nominal lain.\n" +
    "• Scan QRIS pakai DANA, GoPay, OVO, ShopeePay, BCA, atau m-Banking.\n" +
    "• Tekan <b>🔄 Cek Status</b> dan saldo otomatis bertambah!\n" +
    "━━━━━━━━━━━━━━━━━━━━━━"
  );
}
