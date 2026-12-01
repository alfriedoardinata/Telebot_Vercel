import { InlineKeyboard, Keyboard } from "grammy";
import { ADMIN_URL, ADMIN_USERNAME, escapeHtml, formatRupiah } from "./config.js";

export const BTN_KATALOG = "🛍️ Katalog Produk";
export const BTN_TOPUP = "💰 Topup Saldo";
export const BTN_PROFIL = "👤 Profil & Saldo";
export const BTN_RIWAYAT = "📜 Riwayat";
export const BTN_PANDUAN = "ℹ️ Panduan";
export const BTN_ADMIN_CONTACT = "💬 Hubungi Admin";
export const BTN_ADMIN_PANEL = "⚙️ Panel Admin";

export function buildBottomMenu(admin: boolean): Keyboard {
  const kb = new Keyboard()
    .text(BTN_KATALOG).primary()
    .text(BTN_TOPUP).primary()
    .row()
    .text(BTN_PROFIL).primary()
    .text(BTN_RIWAYAT).primary()
    .row()
    .text(BTN_PANDUAN)
    .text(BTN_ADMIN_CONTACT);

  if (admin) {
    kb.row().text(BTN_ADMIN_PANEL).success();
  }

  return kb.resized().persistent();
}

export function buildMainMenuInline(admin: boolean): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text("🛍️ Beli Produk", "menu_katalog").primary()
    .text("💰 Topup Saldo", "menu_topup").primary()
    .row()
    .text("👤 Profil & Saldo", "menu_profil").primary()
    .text("📜 Riwayat", "menu_riwayat").primary()
    .row()
    .text("ℹ️ Panduan", "menu_panduan")
    .text("💬 Hubungi Admin", "menu_admin");

  if (admin) {
    kb.row().text("⚙️ Panel Admin", "adm_panel").success();
  }

  kb.row().text("🔄 Segarkan Bot", "menu_start");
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
    "Silakan pilih menu di bawah:"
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
    "• Klaim produk manual (Slot Tumbal)\n" +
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
