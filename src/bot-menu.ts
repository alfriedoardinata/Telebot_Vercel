export type BotCommandSpec = {
  command: string;
  description: string;
};

/** Commands shown in the blue Telegram Menu Button for regular users. */
export const USER_BOT_COMMANDS: readonly BotCommandSpec[] = [
  { command: "menu", description: "Tampilkan menu utama" },
  { command: "cek", description: "Cek nomor standar (Rp1.000)" },
  { command: "cek_instan", description: "Cek nomor instan (Rp1.500)" },
  { command: "topup", description: "Isi saldo via QRIS otomatis" },
  { command: "saldo", description: "Lihat saldo & kuota gratis" },
  { command: "trial", description: "Klaim 1x cek gratis" },
  { command: "referral", description: "Undang teman & dapat bonus cek" },
  { command: "riwayat", description: "Lihat riwayat transaksi" },
  { command: "bantuan", description: "Panduan & hubungi admin" }
];

/** Admin-only commands prepended to the admin's private chat Menu Button. */
export const ADMIN_ONLY_BOT_COMMANDS: readonly BotCommandSpec[] = [
  { command: "omzet", description: "Ringkasan omzet, cek & pengguna" },
  { command: "batas_cek", description: "Atur atau lihat batas cek" },
  { command: "batas_cek_reset", description: "Reset siklus batas cek ke 0" },
  { command: "cashi_log", description: "Log top up & polling Cashi.id" },
  { command: "sibagi_log", description: "Log polling & top up Sibagi" },
  { command: "sibagi_pending", description: "Top up menunggu verifikasi" },
  { command: "cek_pending", description: "Antrean cek nomor pending" },
  { command: "cek_bersihkan", description: "Bersihkan antrean cek lama" },
  { command: "cek_total", description: "Statistik total cek nomor" },
  { command: "maintenance_status", description: "Status maintenance bot" },
  { command: "broadcast", description: "Kirim pengumuman ke pengguna" },
  { command: "sync_menu", description: "Sinkronkan tombol menu bot" }
];

/** Commands shown in the admin's own private chat (admin tools first, then user commands). */
export const ADMIN_BOT_COMMANDS: readonly BotCommandSpec[] = [
  ...ADMIN_ONLY_BOT_COMMANDS,
  ...USER_BOT_COMMANDS
];

/** Escape special HTML characters for safe Telegram parse_mode="HTML" messages. */
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Wrap a value in Telegram HTML <code> tags so users can tap once to copy. */
export function htmlCode(value: unknown): string {
  return `<code>${escapeHtml(value)}</code>`;
}

export type BotMenuApi = {
  setChatMenuButton: (other: { chat_id?: number; menu_button: { type: "commands" } }) => Promise<unknown>;
  setMyCommands: (
    commands: readonly BotCommandSpec[],
    other?: { scope?: { type: "all_private_chats" } | { type: "chat"; chat_id: number } }
  ) => Promise<unknown>;
};

/** Register the blue Telegram Menu Button and separated User vs Admin command scopes. */
export async function syncBotMenus(
  api: BotMenuApi,
  adminId: number | null
): Promise<{ userCount: number; adminCount: number }> {
  await api.setChatMenuButton({ menu_button: { type: "commands" } });
  await api.setMyCommands(USER_BOT_COMMANDS, { scope: { type: "all_private_chats" } });

  let adminCount = 0;
  if (adminId !== null && Number.isSafeInteger(adminId) && adminId > 0) {
    await api.setMyCommands(ADMIN_BOT_COMMANDS, {
      scope: { type: "chat", chat_id: adminId }
    });
    adminCount = ADMIN_BOT_COMMANDS.length;
  }

  return { userCount: USER_BOT_COMMANDS.length, adminCount };
}

/** Detect when a user pastes a standalone Indonesian mobile number (08..., 628..., +628...)
 * without a slash command, returning normalized E.164 (+628...) or null. */
export function tryParseQuickPhone(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.length > 24) return null;
  if (!/^[+\d\s()-]+$/.test(trimmed)) return null;
  const digits = trimmed.replace(/[\s()-]/g, "");
  const phone = digits.startsWith("+62")
    ? digits
    : digits.startsWith("62")
      ? `+${digits}`
      : digits.startsWith("0")
        ? `+62${digits.slice(1)}`
        : "";
  return /^\+628\d{7,11}$/.test(phone) ? phone : null;
}

function fmtRp(value: unknown): string {
  const n = Number(value ?? 0);
  return "Rp" + (Number.isFinite(n) ? n : 0).toLocaleString("id-ID");
}

function fmtNum(value: unknown): string {
  const n = Number(value ?? 0);
  return (Number.isFinite(n) ? n : 0).toLocaleString("id-ID");
}

export function formatOmzetSummary(raw: Record<string, unknown>): string {
  const todayLabel = escapeHtml(raw.today_label ?? "hari ini");
  const monthLabel = escapeHtml(raw.month_label ?? "bulan ini");

  return (
    `📊 <b>RINGKASAN BISNIS BOT (WIB)</b>\n\n` +
    `📅 <b>Hari ini (${todayLabel})</b>\n` +
    `• Top up masuk: <b>${fmtRp(raw.today_topup_idr)}</b> (${fmtNum(raw.today_topup_count)} trx)\n` +
    `• Cek selesai: <b>${fmtNum(raw.today_checks_total)}</b> ` +
    `(Standar: ${fmtNum(raw.today_checks_standard)} · Instan: ${fmtNum(raw.today_checks_instant)})\n` +
    `• Pemakaian saldo cek: ${fmtRp(raw.today_checks_revenue_idr)}\n` +
    `• User baru: ${fmtNum(raw.today_new_users)}\n\n` +
    `🗓 <b>Bulan ini (${monthLabel})</b>\n` +
    `• Top up masuk: <b>${fmtRp(raw.month_topup_idr)}</b> (${fmtNum(raw.month_topup_count)} trx)\n` +
    `• Cek selesai: <b>${fmtNum(raw.month_checks_total)}</b> ` +
    `(Standar: ${fmtNum(raw.month_checks_standard)} · Instan: ${fmtNum(raw.month_checks_instant)})\n` +
    `• Pemakaian saldo cek: ${fmtRp(raw.month_checks_revenue_idr)}\n` +
    `• User baru: ${fmtNum(raw.month_new_users)}\n\n` +
    `👥 <b>Pengguna & Dompet (Total)</b>\n` +
    `• Total user: ${fmtNum(raw.total_users)} (Aktif: ${fmtNum(raw.active_users)} · Blokir: ${fmtNum(raw.blocked_users)})\n` +
    `• Total top up sepanjang waktu: <b>${fmtRp(raw.total_topup_idr)}</b> (${fmtNum(raw.total_topup_count)} trx)\n` +
    `• Total saldo user mengendap: ${fmtRp(raw.total_wallet_balance_idr)}\n` +
    `• Total kuota gratis tersisa: ${fmtNum(raw.total_free_checks)}x\n` +
    `• Antrean cek pending: ${fmtNum(raw.pending_checks_count)}`
  );
}
