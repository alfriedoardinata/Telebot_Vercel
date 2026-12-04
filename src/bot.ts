import { Bot, InlineKeyboard, type Context } from "grammy";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { dynamicQris } from "./qris.js";
import { createSibagiPayment, getSibagiPaymentStatus } from "./sibagi.js";
import { CASHI_MAX_AMOUNT_IDR, CASHI_MIN_AMOUNT_IDR, checkCashiStatus, createCashiPayment } from "./cashi.js";
import {
  CASHI_PAYMENT_SELECT,
  CASHI_USER_CHECK_COOLDOWN_MS,
  buildCashiCreditReceiptMessage,
  buildCashiExpiredMessage,
  buildCashiQrCaption,
  formatCashiLogMessage,
  reconcileCashiPayment,
  type CashiPaymentRow
} from "./cashi-payment.js";
import {
  SIBAGI_PAYMENT_SELECT,
  SIBAGI_USER_CHECK_COOLDOWN_MS,
  buildCreditReceiptMessage,
  buildExpiredMessage,
  buildSibagiQrCaption,
  computeBotExpiresAt,
  deleteQrMessageSafely,
  fetchWalletBalance,
  formatSibagiLogMessage,
  getEffectiveExpiryMs,
  getRemainingMinutes,
  getSibagiAutoCreditMaxIdr,
  grantReferralFirstTopupAndNotify,
  isPaidProviderStatus,
  reconcileSibagiPayment,
  type SibagiPaymentRow,
  type TelegramMessenger
} from "./sibagi-payment.js";
import { InputFile } from "grammy";
import QRCode from "qrcode";
import { searchGetcontact, getGetcontactTags } from "./getcontact-client.js";
import { enqueueManualCheck } from "./check-request.js";
import { automationEnabled, processCheckTick, RESULT_QUICK_ACTIONS_KEYBOARD } from "./check-worker.js";
import { sendCheckResult } from "./telegram-result.js";
import { parseCheckLimitStatus, recordCompletedCheckAndNotify } from "./check-usage-alert.js";
import { escapeHtml, formatOmzetSummary, htmlCode, syncBotMenus, tryParseQuickPhone } from "./bot-menu.js";
import {
  BROADCAST_STALE_SECONDS,
  claimAndRunBroadcastBatch,
  classifyTelegramSendError,
  countActiveBroadcastRecipients,
  extractGrammyErrorInfo,
  formatBroadcastPreviewText,
  getBroadcastCampaign,
  saveBroadcastCampaign,
  type BroadcastCampaign,
  type BroadcastSender
} from "./broadcast.js";

// ==========================================
// 1. ENVIRONMENT VARIABLES
// ==========================================

const token = process.env.BOT_TOKEN;
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!token || !supabaseUrl || !supabaseKey) {
  throw new Error(
    "Environment Telegram/Supabase belum lengkap. Periksa BOT_TOKEN, SUPABASE_URL dan SUPABASE_SERVICE_ROLE_KEY."
  );
}

export const bot = new Bot(token);

const db = createClient(supabaseUrl, supabaseKey, {
  auth: {
    persistSession: false,
    autoRefreshToken: false
  }
});

// Telegram numeric admin ID. Set ADMIN_TELEGRAM_ID in Vercel.
const adminIdRaw = process.env.ADMIN_TELEGRAM_ID ?? "";
const adminId = /^\d+$/.test(adminIdRaw) ? Number(adminIdRaw) : null;
if (adminId !== null && !Number.isSafeInteger(adminId)) throw new Error("Invalid ADMIN_TELEGRAM_ID");

const MAINTENANCE_SETTING_KEY = "bot_maintenance";
const DEFAULT_MAINTENANCE_MESSAGE =
  "⚠️ Bot sedang maintenance untuk pembaruan layanan.\n" +
  "Permintaan cek sementara ditutup dan saldo tidak dipotong.\n" +
  "Silakan coba lagi setelah maintenance selesai.";

type BotMaintenance = {
  enabled: boolean;
  message: string;
  source?: string;
};

async function getBotMaintenance(): Promise<BotMaintenance> {
  const { data, error } = await db
    .from("gtc_bot_settings")
    .select("setting_value")
    .eq("setting_key", MAINTENANCE_SETTING_KEY)
    .maybeSingle();

  if (error) throw error;

  const value = data?.setting_value as
    | { enabled?: unknown; message?: unknown; source?: unknown }
    | null
    | undefined;

  return {
    enabled: value?.enabled === true,
    message:
      typeof value?.message === "string" && value.message.trim()
        ? value.message.trim()
        : DEFAULT_MAINTENANCE_MESSAGE,
    source: typeof value?.source === "string" ? value.source : undefined
  };
}

async function saveBotMaintenance(
  enabled: boolean,
  updatedBy: number,
  message = DEFAULT_MAINTENANCE_MESSAGE,
  source = "manual"
) {
  const { error } = await db.from("gtc_bot_settings").upsert(
    {
      setting_key: MAINTENANCE_SETTING_KEY,
      setting_value: {
        enabled,
        message,
        source,
        updated_by: updatedBy
      },
      updated_at: new Date().toISOString()
    },
    { onConflict: "setting_key" }
  );

  if (error) throw error;
}

function isBotAdmin(telegramId: number | undefined): boolean {
  return adminId !== null && telegramId === adminId;
}

// Admin can always reach the bot to switch maintenance off. All customer
// updates are stopped before /start, /cek, payments, and menu callbacks run.
bot.use(async (ctx, next) => {
  if (isBotAdmin(ctx.from?.id)) return next();

  try {
    const maintenance = await getBotMaintenance();
    if (!maintenance.enabled) return next();

    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery({
        text: maintenance.message.slice(0, 180),
        show_alert: true
      });
    } else if (ctx.chat) {
      await ctx.reply(maintenance.message);
    }
    return;
  } catch (error) {
    console.error("Bot maintenance setting could not be read");
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery({
        text: "Bot sementara tidak tersedia. Silakan coba lagi nanti.",
        show_alert: true
      });
    } else if (ctx.chat) {
      await ctx.reply("Bot sementara tidak tersedia. Silakan coba lagi nanti.");
    }
    return;
  }
});

bot.command("maintenance_on", async (ctx) => {
  if (!ctx.from || !isBotAdmin(ctx.from.id)) {
    return ctx.reply("⛔ Perintah ini khusus admin.");
  }

  const customMessage = ctx.match.trim();
  const message = customMessage || DEFAULT_MAINTENANCE_MESSAGE;
  if (message.length > 180) {
    return ctx.reply("Pesan maintenance maksimal 180 karakter agar tampil saat pengguna menekan tombol.");
  }

  try {
    await saveBotMaintenance(true, ctx.from.id, message, "manual");
    await ctx.reply(
      `✅ Maintenance aktif. Pengguna akan menerima pesan ini:\n\n${message}`
    );
  } catch (error) {
    console.error("Could not enable bot maintenance");
    await ctx.reply("❌ Gagal mengaktifkan maintenance. Periksa tabel pengaturan Supabase.");
  }
});

bot.command("maintenance_off", async (ctx) => {
  if (!ctx.from || !isBotAdmin(ctx.from.id)) {
    return ctx.reply("⛔ Perintah ini khusus admin.");
  }

  try {
    await saveBotMaintenance(false, ctx.from.id, DEFAULT_MAINTENANCE_MESSAGE, "manual");
    await ctx.reply("✅ Maintenance nonaktif. Bot kembali menerima pesan pengguna.");
  } catch (error) {
    console.error("Could not disable bot maintenance");
    await ctx.reply("❌ Gagal mematikan maintenance. Periksa tabel pengaturan Supabase.");
  }
});

bot.command("maintenance_status", async (ctx) => {
  if (!isBotAdmin(ctx.from?.id)) {
    return ctx.reply("⛔ Perintah ini khusus admin.");
  }

  try {
    const maintenance = await getBotMaintenance();
    const sourceInfo = maintenance.source === "check_limit"
      ? "\nSumber: otomatis (batas cek tercapai)"
      : maintenance.source === "manual"
        ? "\nSumber: manual admin"
        : "";
    await ctx.reply(
      maintenance.enabled
        ? `⚠️ Maintenance sedang AKTIF.${sourceInfo}\n\nPesan pengguna:\n${maintenance.message}`
        : "✅ Maintenance sedang NONAKTIF."
    );
  } catch (error) {
    console.error("Could not read bot maintenance status");
    await ctx.reply("❌ Status maintenance tidak terbaca. Periksa tabel pengaturan Supabase.");
  }
});

bot.command(["omzet", "statistik"], async (ctx) => {
  const userId = ctx.from?.id;
  if (!isBotAdmin(userId) || !userId || ctx.chat?.type !== "private") {
    return ctx.reply("⛔ Perintah ini khusus admin di chat pribadi dengan bot.");
  }
  try {
    const { data, error } = await db.rpc("gtc_admin_business_summary");
    if (error || !data || typeof data !== "object") {
      console.error("Admin business summary RPC failed:", error);
      return ctx.reply("❌ Gagal membaca ringkasan omzet. Pastikan migrasi SQL terbaru sudah dijalankan.");
    }
    return ctx.reply(formatOmzetSummary(data as Record<string, unknown>), { parse_mode: "HTML" });
  } catch (error) {
    console.error("omzet command error:", error);
    return ctx.reply("❌ Gagal membaca ringkasan omzet.");
  }
});

bot.command("batas_cek", async (ctx) => {
  const userId = ctx.from?.id;
  if (!isBotAdmin(userId) || !userId || ctx.chat?.type !== "private") {
    return ctx.reply("⛔ Perintah ini khusus admin di chat pribadi dengan bot.");
  }
  const arg = ctx.match.trim();
  try {
    if (!arg) {
      const { data, error } = await db.rpc("gtc_get_check_limit_status");
      if (error) throw error;
      const st = parseCheckLimitStatus(data);
      const maintLine = st.maintenanceEnabled
        ? (st.maintenanceSource === "check_limit" ? "AKTIF (otomatis batas cek)" : "AKTIF (manual)")
        : "NONAKTIF";
      return ctx.reply(
        `📊 <b>STATUS BATAS CEK SIKLUS #${st.cycleId}</b>\n\n` +
          `• Terpakai: <b>${st.usedCount} / ${st.limitCount}</b> cek\n` +
          `• Sisa: <b>${st.remaining}</b> cek\n` +
          `• Maintenance: ${escapeHtml(maintLine)}\n\n` +
          `Ubah batas: ${htmlCode("/batas_cek 38")}\n` +
          `Reset ke 0: ${htmlCode("/batas_cek_reset")}`,
        { parse_mode: "HTML" }
      );
    }

    if (!/^\d+$/.test(arg)) {
      return ctx.reply(`Format salah. Contoh: ${htmlCode("/batas_cek 35")} atau ${htmlCode("/batas_cek 38")}`, { parse_mode: "HTML" });
    }
    const newLimit = Number(arg);
    if (!Number.isSafeInteger(newLimit) || newLimit < 1 || newLimit > 100000) {
      return ctx.reply("Batas cek harus angka antara 1 sampai 100000.");
    }

    const { data, error } = await db.rpc("gtc_set_check_limit", {
      p_limit: newLimit,
      p_admin_id: userId
    });
    if (error) throw error;
    const st = parseCheckLimitStatus(data);
    const maintNote = st.maintenanceAutoDisabled
      ? "\n✅ Mode maintenance otomatis dimatikan; bot kembali melayani pengguna."
      : st.maintenanceEnabled
        ? (st.maintenanceSource === "manual"
          ? "\nℹ️ Maintenance manual masih aktif (gunakan /maintenance_off jika ingin membuka bot)."
          : "\n⚠️ Pemakaian saat ini sudah mencapai/melewati batas baru; maintenance tetap aktif.")
        : "";

    return ctx.reply(
      `✅ <b>BATAS CEK DIPERBARUI</b>\n\n` +
        `• Siklus: #${st.cycleId}\n` +
        `• Terpakai: <b>${st.usedCount} / ${st.limitCount}</b> cek\n` +
        `• Sisa: <b>${st.remaining}</b> cek${maintNote}`,
      { parse_mode: "HTML" }
    );
  } catch (error) {
    console.error("batas_cek command failed:", error);
    return ctx.reply("❌ Gagal memproses batas cek. Pastikan migrasi SQL terbaru sudah dijalankan.");
  }
});

bot.command("batas_cek_reset", async (ctx) => {
  const userId = ctx.from?.id;
  if (!isBotAdmin(userId) || !userId || ctx.chat?.type !== "private") {
    return ctx.reply("⛔ Perintah ini khusus admin di chat pribadi dengan bot.");
  }
  const arg = ctx.match.trim();
  let startCount = 0;
  if (arg) {
    if (!/^\d+$/.test(arg)) {
      return ctx.reply(`Format: ${htmlCode("/batas_cek_reset")} atau ${htmlCode("/batas_cek_reset 0")}`, { parse_mode: "HTML" });
    }
    startCount = Number(arg);
    if (!Number.isSafeInteger(startCount) || startCount < 0 || startCount > 100000) {
      return ctx.reply("Angka awal harus antara 0 sampai 100000.");
    }
  }
  try {
    const { data, error } = await db.rpc("gtc_reset_check_limit_cycle", {
      p_start_count: startCount,
      p_admin_id: userId
    });
    if (error) throw error;
    const st = parseCheckLimitStatus(data);
    const maintNote = st.maintenanceAutoDisabled
      ? "\n✅ Mode maintenance otomatis dimatikan; bot kembali melayani pengguna."
      : st.maintenanceEnabled && st.maintenanceSource === "manual"
        ? "\nℹ️ Maintenance manual masih aktif (gunakan /maintenance_off jika ingin membuka bot)."
        : "";

    return ctx.reply(
      `🔄 <b>SIKLUS BATAS CEK DIRESET</b>\n\n` +
        `• Siklus baru: #${st.cycleId}\n` +
        `• Terpakai: <b>${st.usedCount} / ${st.limitCount}</b> cek\n` +
        `• Sisa: <b>${st.remaining}</b> cek${maintNote}`,
      { parse_mode: "HTML" }
    );
  } catch (error) {
    console.error("batas_cek_reset command failed:", error);
    return ctx.reply("❌ Gagal mereset siklus batas cek. Pastikan migrasi SQL terbaru sudah dijalankan.");
  }
});

const botTelegramMessenger: TelegramMessenger = {
  async sendMessage(chatId: number, text: string, replyMarkup?: unknown, parseMode?: "HTML") {
    await bot.api.sendMessage(
      chatId,
      text,
      {
        ...(parseMode ? { parse_mode: parseMode } : {}),
        ...(replyMarkup ? { reply_markup: replyMarkup as never } : {})
      }
    );
  },
  async deleteMessage(chatId: number, messageId: number) {
    await bot.api.deleteMessage(chatId, messageId);
  }
};

bot.command("sync_menu", async (ctx) => {
  if (!isBotAdmin(ctx.from?.id) || ctx.chat?.type !== "private") {
    return ctx.reply("⛔ Perintah ini khusus admin di chat pribadi dengan bot.");
  }
  try {
    const result = await syncBotMenus(bot.api, adminId);
    return ctx.reply(
      `✅ <b>Tombol Menu Biru berhasil disinkronkan!</b>\n\n` +
        `👤 Menu pengguna biasa: ${result.userCount} perintah\n` +
        `🛠 Menu khusus chat admin: ${result.adminCount} perintah\n\n` +
        `Tutup lalu buka ulang chat bot jika tombol menu belum langsung berubah.`,
      { parse_mode: "HTML" }
    );
  } catch (error) {
    console.error("Failed to sync bot menu commands:", error);
    return ctx.reply("❌ Gagal menyinkronkan tombol menu bot. Periksa log Vercel.");
  }
});

async function notifyAdminForReview(paymentId: string, telegramId: number, amount: number, total: number) {
  if (adminId === null) {
    console.error("ADMIN_TELEGRAM_ID missing: admin notification disabled");
    return;
  }
  try {
    await bot.api.sendMessage(
      adminId,
      `🔔 <b>VERIFIKASI TOP UP SIBAGI</b>\n\n` +
        `Pengguna: ${htmlCode(telegramId)}\n` +
        `Saldo: ${escapeHtml(formatRp(amount))}\n` +
        `Total dibayar: ${escapeHtml(formatRp(total))}\n` +
        `Payment ID: ${htmlCode(paymentId)}\n\n` +
        `Pastikan transaksi yang SAMA benar-benar diterima di dashboard Sibagi sebelum menyetujui.`,
      {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard().text("✅ Sudah diverifikasi — kredit saldo", `sibagi_approve_${paymentId}`)
      }
    );
  } catch (error) {
    console.error("Cannot notify admin (admin must /start the bot first):", error);
  }
}

const STANDARD_CHECK_PRICE = 1000;
const INSTANT_CHECK_PRICE = 1500;

const formatRp = (amount: number) =>
  "Rp" + amount.toLocaleString("id-ID");

// ==========================================
// 2. MENU UTAMA
// ==========================================

function mainMenu() {
  return new InlineKeyboard()
    .text("🔎 Cek Nomor", "check")
    .text("🎁 Claim Trial", "trial")
    .row()
    .text("👥 Referral", "referral")
    .text("💰 Saldo", "balance")
    .row()
    .text("💳 Top Up", "topup")
    .text("📜 Riwayat", "history")
    .row()
    .text("❓ Bantuan", "help")
    .row()
    .text("💬 Hubungi Admin", "contact_admin");
}

// ==========================================
// 3. REGISTRASI USER
// ==========================================

async function register(
  user: {
    id: number;
    username?: string;
    first_name: string;
  },
  ref?: number
) {
  const { data: existing, error: lookupError } = await db
    .from("gtc_users")
    .select("telegram_id")
    .eq("telegram_id", user.id)
    .maybeSingle();

  if (lookupError) throw lookupError;

  const isNewUser = !existing;

  if (isNewUser) {
    const { error } = await db
      .from("gtc_users")
      .insert({
        telegram_id: user.id,
        username: user.username ?? null,
        first_name: user.first_name
      });

    if (error && error.code !== "23505") {
      throw error;
    }
  } else {
    // Jika pengguna dulu sempat memblokir bot lalu aktif lagi, aktifkan kembali untuk broadcast.
    await db
      .from("gtc_users")
      .update({ bot_blocked_at: null })
      .eq("telegram_id", user.id)
      .not("bot_blocked_at", "is", null);
  }

  const { error: walletError } = await db
    .from("gtc_wallets")
    .upsert(
      { telegram_id: user.id },
      {
        onConflict: "telegram_id",
        ignoreDuplicates: true
      }
    );

  if (walletError) throw walletError;

  // Referral hanya diproses saat registrasi baru.
  if (isNewUser && ref && ref !== user.id) {
    const { data: referrer, error: refError } = await db
      .from("gtc_users")
      .select("telegram_id")
      .eq("telegram_id", ref)
      .maybeSingle();

    if (refError) throw refError;

    if (referrer) {
      const { error: insertReferralError } = await db
        .from("gtc_referrals")
        .upsert(
          {
            referred_telegram_id: user.id,
            referrer_telegram_id: ref
          },
          {
            onConflict: "referred_telegram_id",
            ignoreDuplicates: true
          }
        );

      if (insertReferralError) {
        console.error("Referral error:", insertReferralError);
      }

      const { error: updateReferralError } = await db
        .from("gtc_users")
        .update({ referred_by: ref })
        .eq("telegram_id", user.id)
        .is("referred_by", null);

      if (updateReferralError) {
        console.error("Update referral error:", updateReferralError);
      }
    }
  }
}

// ==========================================
// 4. CEK SALDO
// ==========================================

async function getBalance(userId: number) {
  const { data, error } = await db
    .from("gtc_wallets")
    .select("balance_idr,free_checks")
    .eq("telegram_id", userId)
    .single();

  if (error) throw error;

  return (
    "💰 SALDO GETCONTACT\n\n" +
    "💵 Saldo: " +
    formatRp(Number(data.balance_idr)) +
    "\n" +
    "🎁 Kuota gratis: " +
    data.free_checks +
    "x\n\n" +
    "🔎 Harga cek standar: " +
    formatRp(STANDARD_CHECK_PRICE) +
    "\n⚡ Harga cek instan: " +
    formatRp(INSTANT_CHECK_PRICE)
  );
}

// ==========================================
// 5. COMMAND /START
// ==========================================

bot.command("start", async (ctx) => {
  if (!ctx.from) return;

  const raw = ctx.match?.trim() ?? "";
  const refMatch = /^ref_(\d+)$/.exec(raw);

  const ref = refMatch
    ? Number(refMatch[1])
    : undefined;

  await register(ctx.from, ref);

  const saldo = await getBalance(ctx.from.id);

  await ctx.reply(
    "👋 Selamat datang, " +
      ctx.from.first_name +
      "!\n\n" +
      "🤖 GETCONTACT CHECKER BOT\n\n" +
      saldo +
      "\n\nSilakan pilih menu di bawah:",
    {
      reply_markup: mainMenu()
    }
  );
});

// ==========================================
// 6. COMMAND /MENU
// ==========================================

bot.command("menu", async (ctx) => {
  if (ctx.from) await register(ctx.from);

  await ctx.reply(
    "🏠 MENU UTAMA\n\nSilakan pilih layanan:",
    {
      reply_markup: mainMenu()
    }
  );
});

const botBroadcastSender: BroadcastSender = {
  async sendText(chatId, text) {
    try {
      await bot.api.sendMessage(chatId, text);
      return { status: "sent" };
    } catch (error) {
      const info = extractGrammyErrorInfo(error);
      return classifyTelegramSendError(info.status, info.description, info.retryAfter);
    }
  },
  async copyMessage(toChatId, fromChatId, messageId) {
    try {
      await bot.api.copyMessage(toChatId, fromChatId, messageId);
      return { status: "sent" };
    } catch (error) {
      const info = extractGrammyErrorInfo(error);
      return classifyTelegramSendError(info.status, info.description, info.retryAfter);
    }
  },
  async notifyAdmin(text, replyMarkup, parseMode) {
    if (adminId === null) return;
    await bot.api.sendMessage(adminId, text, {
      ...(parseMode ? { parse_mode: parseMode } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup as never } : {})
    });
  }
};

function describeReplyMessage(msg: NonNullable<Context["message"]>["reply_to_message"]): string {
  if (!msg) return "Pesan";
  if ("photo" in msg && msg.photo) return `Foto${msg.caption ? ` + caption: "${msg.caption.slice(0, 120)}"` : ""}`;
  if ("video" in msg && msg.video) return `Video${msg.caption ? ` + caption: "${msg.caption.slice(0, 120)}"` : ""}`;
  if ("document" in msg && msg.document) return `Dokumen${msg.caption ? ` + caption: "${msg.caption.slice(0, 120)}"` : ""}`;
  if ("text" in msg && msg.text) return msg.text.slice(0, 200);
  return "Media / pesan yang dibalas";
}

bot.command("broadcast", async (ctx) => {
  const userId = ctx.from?.id;
  if (!isBotAdmin(userId) || !userId || ctx.chat?.type !== "private") {
    return ctx.reply("⛔ Perintah broadcast khusus admin dan hanya bisa digunakan lewat chat pribadi dengan bot.");
  }
  const text = ctx.match.trim();
  const replied = ctx.message?.reply_to_message;
  const mode: "text" | "copy" = !text && replied ? "copy" : "text";
  if (mode === "text" && !text) {
    return ctx.reply(
      `Format broadcast:\n` +
        `1. Teks langsung: ${htmlCode("/broadcast Halo, layanan sudah aktif kembali.")}\n` +
        `2. Foto/media/teks berformat: balas (reply) pesan yang ingin disebar lalu kirim ${htmlCode("/broadcast")}`,
      { parse_mode: "HTML" }
    );
  }
  if (mode === "text" && text.length > 3500) {
    return ctx.reply("Pesan broadcast maksimal 3.500 karakter.");
  }

  try {
    const current = await getBroadcastCampaign(db);
    if (["confirm", "processing", "sending"].includes(current.phase)) {
      return ctx.reply("ℹ️ Masih ada broadcast yang belum selesai. Cek status, lanjutkan, atau batalkan dengan /broadcast_status.");
    }
    const totalTargets = await countActiveBroadcastRecipients(db, adminId);
    if (totalTargets === 0) return ctx.reply("Belum ada pengguna aktif terdaftar untuk menerima broadcast.");

    const campaignId = randomUUID();
    const previewLabel = mode === "copy" ? describeReplyMessage(replied) : undefined;
    const campaign: BroadcastCampaign = {
      phase: "confirm",
      campaignId,
      mode,
      ...(mode === "copy" && replied
        ? { sourceChatId: ctx.chat.id, sourceMessageId: replied.message_id, previewLabel }
        : { text }),
      totalTargets,
      lastTelegramId: 0,
      retryIds: [],
      excludeAdminId: adminId,
      processed: 0,
      sent: 0,
      blocked: 0,
      failed: 0
    };
    await saveBroadcastCampaign(db, campaign, userId);
    await ctx.reply(
      formatBroadcastPreviewText({
        mode,
        text: mode === "text" ? text : undefined,
        previewLabel,
        targetCount: totalTargets
      }),
      {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard()
          .text("✅ Kirim", `broadcast_send_${campaignId}`)
          .text("✖️ Batal", `broadcast_cancel_${campaignId}`)
      }
    );
  } catch (error) {
    console.error("Broadcast prepare failed:", error);
    await ctx.reply("❌ Gagal menyiapkan broadcast. Pastikan database & migrasi terbaru tersedia; belum ada pesan yang dikirim.");
  }
});

bot.command("broadcast_status", async (ctx) => {
  const userId = ctx.from?.id;
  if (!isBotAdmin(userId) || !userId || ctx.chat?.type !== "private") {
    return ctx.reply("⛔ Perintah ini khusus admin di chat pribadi dengan bot.");
  }
  try {
    const campaign = await getBroadcastCampaign(db);
    if (campaign.phase === "idle" || !campaign.campaignId) {
      return ctx.reply("✅ Tidak ada broadcast aktif. Buat broadcast baru dengan /broadcast pesan atau reply media + /broadcast.");
    }
    const total = campaign.totalTargets ?? campaign.targetIds?.length ?? 0;
    const doneCount = campaign.processed ?? campaign.cursor ?? 0;
    const progress =
      `Status: ${campaign.phase}\n` +
      `Progres: ${doneCount}/${Math.max(total, doneCount)}\n` +
      `• Terkirim: ${campaign.sent ?? 0}\n` +
      `• Diblokir / tidak aktif: ${campaign.blocked ?? 0}\n` +
      `• Gagal lain: ${campaign.failed ?? 0}`;
    const keyboard = new InlineKeyboard();
    if (campaign.phase === "confirm") {
      keyboard.text("✅ Kirim", `broadcast_send_${campaign.campaignId}`)
        .text("✖️ Batal", `broadcast_cancel_${campaign.campaignId}`);
    } else if (campaign.phase === "sending") {
      keyboard.text("➡️ Lanjutkan sekarang", `broadcast_next_${campaign.campaignId}`)
        .text("⏹ Batalkan sisa", `broadcast_cancel_${campaign.campaignId}`);
    } else if (campaign.phase === "processing") {
      const updatedAtMs = campaign.updatedAt ? Date.parse(campaign.updatedAt) : Number.NaN;
      const stale = !Number.isFinite(updatedAtMs) || Date.now() - updatedAtMs > BROADCAST_STALE_SECONDS * 1000;
      if (stale) {
        keyboard.text("🔄 Pulihkan / lanjutkan", `broadcast_resume_${campaign.campaignId}`)
          .text("⏹ Batalkan sisa", `broadcast_cancel_${campaign.campaignId}`);
      }
    }
    return ctx.reply(
      `📣 <b>STATUS BROADCAST</b>\n${escapeHtml(progress)}` +
        (campaign.phase === "sending" ? "\n\n⏱ Sisa pengiriman otomatis dilanjutkan oleh cron (±180–220 user/menit)." : "") +
        (campaign.phase === "processing" ? "\n\nJika status proses masih baru, tunggu sebentar lalu cek lagi." : ""),
      {
        parse_mode: "HTML",
        ...(keyboard.inline_keyboard.length ? { reply_markup: keyboard } : {})
      }
    );
  } catch {
    return ctx.reply("❌ Status broadcast tidak bisa dibaca dari database.");
  }
});

bot.callbackQuery(/^broadcast_(send|next|resume|cancel)_([0-9a-f-]{36})$/, async (ctx) => {
  if (!isBotAdmin(ctx.from.id)) {
    return ctx.answerCallbackQuery({ text: "⛔ Khusus admin.", show_alert: true });
  }
  await ctx.answerCallbackQuery();
  const [, action, campaignId] = ctx.match;
  try {
    const campaign = await getBroadcastCampaign(db);
    if (campaign.campaignId !== campaignId) return ctx.reply("ℹ️ Broadcast ini sudah tidak aktif.");
    const updatedAtMs = campaign.updatedAt ? Date.parse(campaign.updatedAt) : Number.NaN;
    const staleProcessing = campaign.phase === "processing" &&
      (!Number.isFinite(updatedAtMs) || Date.now() - updatedAtMs > BROADCAST_STALE_SECONDS * 1000);

    if (action === "cancel") {
      if (campaign.phase === "processing" && !staleProcessing) {
        return ctx.reply("⏳ Batch sedang diproses. Tunggu beberapa detik lalu cek /broadcast_status.");
      }
      if (!["confirm", "sending", "processing"].includes(campaign.phase)) return ctx.reply("⚠️ Broadcast ini tidak bisa dibatalkan.");
      const doneCount = campaign.processed ?? campaign.cursor ?? 0;
      const total = campaign.totalTargets ?? campaign.targetIds?.length ?? 0;
      await saveBroadcastCampaign(db, { phase: "idle" }, ctx.from.id);
      try { await ctx.editMessageReplyMarkup({ reply_markup: undefined }); } catch { /* ignore */ }
      return ctx.reply(
        `✅ Broadcast dihentikan.\nProgres terakhir: ${doneCount}/${Math.max(total, doneCount)}\n` +
          `• Terkirim: ${campaign.sent ?? 0}\n• Diblokir: ${campaign.blocked ?? 0}\n• Gagal lain: ${campaign.failed ?? 0}`
      );
    }

    const allowedPhases: ("confirm" | "sending" | "processing")[] =
      action === "send" ? ["confirm"]
        : action === "next" ? ["sending"]
          : ["processing", "sending"];

    try { await ctx.editMessageReplyMarkup({ reply_markup: undefined }); } catch { /* ignore */ }

    const outcome = await claimAndRunBroadcastBatch({
      db,
      sender: botBroadcastSender,
      campaignId,
      allowedPhases,
      maxBatchSize: 180,
      timeBudgetMs: 16_000,
      notifyProgress: true
    });

    if (outcome.status === "not_claimed") {
      if (outcome.reason === "busy") {
        return ctx.reply("⏳ Broadcast sedang diproses oleh batch lain. Tidak perlu menekan tombol lagi.");
      }
      return ctx.reply("ℹ️ Broadcast ini sudah diproses atau tidak lagi menunggu tindakan ini. Cek /broadcast_status.");
    }
    if (outcome.status === "invalid") {
      return ctx.reply("❌ Data broadcast tidak lengkap dan telah direset. Silakan mulai ulang dengan /broadcast.");
    }
  } catch (error) {
    console.error("Broadcast action error:", error);
    await ctx.reply("❌ Proses broadcast terhenti sementara. Cek /broadcast_status; cron juga akan melanjutkan otomatis bila masih ada sisa.");
  }
});

// ==========================================
// 7. MENU SALDO
// ==========================================

async function handleBalance(ctx: Context) {
  if (!ctx.from) return;
  await register(ctx.from);
  await ctx.reply(await getBalance(ctx.from.id));
}

bot.callbackQuery("balance", async (ctx) => {
  await ctx.answerCallbackQuery();
  await handleBalance(ctx);
});

bot.command("saldo", async (ctx) => {
  await handleBalance(ctx);
});

// ==========================================
// 8. CLAIM FREE TRIAL
// ==========================================

async function handleTrial(ctx: Context) {
  if (!ctx.from) return;
  await register(ctx.from);

  const { data, error } = await db.rpc(
    "gtc_claim_trial",
    {
      p_telegram_id: ctx.from.id
    }
  );

  if (error) {
    console.error("Trial error:", error);

    return ctx.reply(
      "❌ Gagal memproses trial. Hubungi admin."
    );
  }

  if (data) {
    await ctx.reply(
      "🎁 CLAIM TRIAL BERHASIL!\n\n" +
        "Kamu mendapatkan 1x cek nomor gratis.\n\n" +
        "Gunakan menu 🔎 Cek Nomor atau ketik " + htmlCode("/cek 08xxxxxxxxxx") + ".",
      { parse_mode: "HTML" }
    );
  } else {
    await ctx.reply(
      "⚠️ Trial sudah pernah diklaim.\n\n" +
        "Setiap pengguna hanya bisa klaim 1x."
    );
  }
}

bot.callbackQuery("trial", async (ctx) => {
  await ctx.answerCallbackQuery();
  await handleTrial(ctx);
});

bot.command("trial", async (ctx) => {
  await handleTrial(ctx);
});

// ==========================================
// 9. MENU REFERRAL
// ==========================================

async function handleReferral(ctx: Context) {
  if (!ctx.from) return;
  await register(ctx.from);

  const username = process.env.BOT_USERNAME;

  if (!username) {
    return ctx.reply(
      "❌ BOT_USERNAME belum dikonfigurasi."
    );
  }

  const link =
    "https://t.me/" +
    username.replace(/^@/, "") +
    "?start=ref_" +
    ctx.from.id;

  const [referrals, rewardedReferrals] = await Promise.all([
    db.from("gtc_referrals")
      .select("referred_telegram_id", { count: "exact", head: true })
      .eq("referrer_telegram_id", ctx.from.id),
    db.from("gtc_referrals")
      .select("referred_telegram_id", { count: "exact", head: true })
      .eq("referrer_telegram_id", ctx.from.id)
      .not("rewarded_at", "is", null)
  ]);
  const referralStats = !referrals.error && !rewardedReferrals.error
    ? `\n\n👥 Undangan terdaftar: ${referrals.count ?? 0}\n🎁 Bonus yang sudah diberikan: ${rewardedReferrals.count ?? 0}`
    : "";

  await ctx.reply(
    "👥 <b>PROGRAM REFERRAL</b>\n\n" +
      "Ketuk link berikut untuk menyalin & bagikan:\n\n" +
      htmlCode(link) +
      "\n\n" +
      "🎁 Kamu mendapat 1 kuota cek gratis untuk setiap pengguna baru yang mendaftar lewat link ini dan melakukan top up pertamanya (minimal Rp1.000). " +
      "Bonus otomatis masuk sebagai 1 kuota cek gratis dan bot mengirim pemberitahuan." +
      referralStats,
    { parse_mode: "HTML", link_preview_options: { is_disabled: true } }
  );
}

bot.callbackQuery("referral", async (ctx) => {
  await ctx.answerCallbackQuery();
  await handleReferral(ctx);
});

bot.command("referral", async (ctx) => {
  await handleReferral(ctx);
});

// ==========================================
// 10. MENU CEK NOMOR
// ==========================================

bot.callbackQuery("check", async (ctx) => {
  await ctx.answerCallbackQuery();
  const showInstant = ctx.chat?.type === "private" && !!ctx.from && automationEnabled(
    process.env.CHECK_AUTOMATION_MODE, ctx.from.id, adminId
  );
  await ctx.reply(
    "🔎 <b>CEK NOMOR</b>\n\n" +
      "💡 <b>Cara paling cepat:</b> langsung kirim nomor HP saja (contoh: " + htmlCode("081234567890") + "), nanti muncul tombol pilih Standar atau Instan!\n\n" +
      "Atau ketik perintah:\n" +
      "• Standar (Rp1.000): " + htmlCode("/cek 08xxxxxxxxxx") +
      (showInstant ? "\n• Instan (Rp1.500): " + htmlCode("/cek_instan 08xxxxxxxxxx") : "") +
      "\n\nHanya kirim nomor milik sendiri atau yang Anda berwenang periksa.\nBiaya dikenakan hanya setelah hasil selesai (kuota gratis dipakai lebih dahulu).",
    { parse_mode: "HTML" }
  );
});

function normalizeCheckPhone(input: string): string {
  const digits = input.trim().replace(/[\s()-]/g, "");
  const phone = digits.startsWith("+62") ? digits : digits.startsWith("62") ? `+${digits}` : digits.startsWith("0") ? `+62${digits.slice(1)}` : "";
  if (!/^\+628\d{7,11}$/.test(phone)) throw new Error("Nomor tidak valid. Gunakan 08..., 628..., atau +628...");
  return phone;
}

async function submitCheckRequest(ctx: Context, mode: "standard" | "instant", raw: string) {
  if (!ctx.from) return;
  const canAutomate = ctx.chat?.type === "private" && automationEnabled(
    process.env.CHECK_AUTOMATION_MODE, ctx.from.id, adminId
  );
  if (mode === "instant" && !canAutomate) {
    return ctx.reply(
      `⚠️ Cek instan belum aktif untuk akun ini.\nGunakan cek standar: ${htmlCode("/cek 08xxxxxxxxxx")} atau hubungi admin.`,
      { parse_mode: "HTML" }
    );
  }
  raw = raw.trim();
  const command = mode === "instant" ? "/cek_instan" : "/cek";
  const selectedPrice = mode === "instant" ? INSTANT_CHECK_PRICE : STANDARD_CHECK_PRICE;
  if (!raw) {
    return ctx.reply(
      `Ketuk untuk salin format lalu ganti nomor:\n${htmlCode(`${command} 08xxxxxxxxxx`)}\n\n(Hanya kirim nomor yang Anda berwenang periksa.)`,
      { parse_mode: "HTML" }
    );
  }
  let phone: string;
  try { phone = normalizeCheckPhone(raw); }
  catch (e) { return ctx.reply(e instanceof Error ? e.message : "Nomor tidak valid"); }
  await register(ctx.from);
  const { data: wallet, error: walletError } = await db.from("gtc_wallets")
    .select("balance_idr,free_checks").eq("telegram_id", ctx.from.id).single();
  if (walletError) return ctx.reply("⚠️ Tidak bisa membaca saldo saat ini.");
  if (Number(wallet.free_checks) < 1 && Number(wallet.balance_idr) < selectedPrice)
    return ctx.reply(`❌ Saldo/kuota belum cukup untuk tarif ${formatRp(selectedPrice)}. Silakan top up atau klaim trial.`);
  let request: Awaited<ReturnType<typeof enqueueManualCheck>>;
  try {
    request = await enqueueManualCheck(db, {
      botId: ctx.me.id, updateId: ctx.update.update_id, telegramId: ctx.from.id, phone
    });
  } catch {
    console.error("Check request insert/duplicate verification failed");
    return ctx.reply("⚠️ Gagal menyimpan permintaan. Coba lagi.");
  }
  if (!request.created) {
    return ctx.reply(`ℹ️ Update ini sudah diproses.\nID: ${request.id}\nStatus: ${request.status}\nTidak ada permintaan atau biaya baru dari update ini.`);
  }
  let automatic = false;
  let fellBackToStandard = false;
  if (canAutomate) {
    if (mode === "instant") {
      const { data: queued, error: queueError } = await db.rpc("gtc_queue_auto_check_instant", { p_id: request.id });
      automatic = !queueError && queued === true;
      if (!automatic) {
        const { data: standardQueued, error: standardError } = await db.rpc("gtc_queue_auto_check", { p_id: request.id });
        fellBackToStandard = !standardError && standardQueued === true;
        automatic = fellBackToStandard;
        console.error("Instant queue unavailable; used standard fallback when available");
      }
    } else {
      const { data: queued, error: queueError } = await db.rpc('gtc_queue_auto_check', { p_id: request.id });
      automatic = !queueError && queued === true;
      if (queueError) console.error('Standard automatic queue unavailable; manual fallback retained');
    }
  }
  const routeMessage = !automatic ? "Menunggu pengecekan admin." : fellBackToStandard
    ? "Mode instan belum siap di database; dialihkan ke cek standar."
    : mode === "instant" ? "⚡ Sedang diproses langsung (±2–5 detik)..."
    : "Masuk antrean cek standar (±10–60 detik).";
  const effectiveMode = mode === "instant" && automatic && !fellBackToStandard ? "instant" : "standard";
  const effectivePrice = effectiveMode === "instant" ? INSTANT_CHECK_PRICE : STANDARD_CHECK_PRICE;
  await ctx.reply(
    `🕓 <b>Permintaan diterima.</b>\n` +
      `Mode: ${effectiveMode === "instant" ? "⚡ instan" : "standar"}\n` +
      `Tarif: ${escapeHtml(formatRp(effectivePrice))} (dipotong setelah hasil selesai; kuota gratis tetap digunakan lebih dahulu).\n` +
      `ID: ${htmlCode(request.id)}\n` +
      `Nomor: ${htmlCode(phone)}\n` +
      `${escapeHtml(routeMessage)} Saldo belum dipotong.`,
    { parse_mode: "HTML" }
  );
  if (adminId !== null) {
    try {
      await bot.api.sendMessage(
        adminId,
        `🔎 <b>PERMINTAAN CEK BARU</b>\n` +
          `Mode: ${effectiveMode === "instant" ? "⚡ instan (langsung Vercel)" : "standar (antrean cron)"}\n` +
          `Tarif: ${escapeHtml(formatRp(effectivePrice))} (kuota gratis tetap digunakan lebih dahulu)\n` +
          `ID: ${htmlCode(request.id)}\n` +
          `User: ${htmlCode(ctx.from.id)}\n` +
          `Nomor: ${htmlCode(phone)}\n\n` +
          `Periksa hanya bila ada dasar izin yang sah.\n` +
          `Cek otomatis: ${htmlCode(`/cek_selesai ${request.id} HASIL`)}\n` +
          `Manual: kirim ${htmlCode(`/cek_selesai ${request.id} `)} diikuti teks hasil asli.\n` +
          `Batalkan: ${htmlCode(`/cek_batal ${request.id}`)}`,
        { parse_mode: "HTML" }
      );
    } catch (e) { console.error("Check admin notification failed", e); }
  }

  // Opsi B: jalankan /cek_instan langsung di Vercel tanpa menunggu Pterodactyl/cron.
  // Jika ada kendala sementara, cron /api/check-worker tetap menjadi fallback otomatis.
  if (effectiveMode === "instant" && token) {
    const adminOnlyId = process.env.CHECK_AUTOMATION_MODE === "admin" && adminId !== null ? adminId : undefined;
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const outcome = await processCheckTick({
          db,
          getTags: getGetcontactTags,
          queueMode: "instant",
          adminOnlyId,
          sendResult: (chatId, text, document, replyMarkup) => sendCheckResult(token, chatId, text, document, replyMarkup),
          notifyAdmin: adminId !== null ? (text) => sendCheckResult(token, adminId, text) : undefined,
          autoCancelOnFailure: true
        });
        // If tick 1 only drained a previous delivery outbox item, run 1 more tick for this new instant job.
        if (!["delivered", "delivery_retry", "delivery_stale"].includes(outcome.status)) {
          break;
        }
      }
    } catch (instantError) {
      console.error("Inline Vercel instant check failed; cron fallback retained:", instantError);
    }
  }
}

bot.command("cek", async (ctx) => submitCheckRequest(ctx, "standard", ctx.match));
bot.command("cek_instan", async (ctx) => submitCheckRequest(ctx, "instant", ctx.match));

bot.callbackQuery(/^quick_check:(standard|instant):(\+628\d{7,11})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const mode = ctx.match[1] as "standard" | "instant";
  const phone = ctx.match[2];
  try { await ctx.editMessageReplyMarkup({ reply_markup: undefined }); } catch { /* ignore */ }
  await submitCheckRequest(ctx, mode, phone);
});

bot.command("cek_bersihkan", async (ctx) => {
  if (!isBotAdmin(ctx.from?.id) || ctx.chat?.type !== "private") {
    return ctx.reply("⛔ Perintah ini khusus admin di chat pribadi dengan bot.");
  }
  const arg = ctx.match.trim();
  let olderThanMinutes = 30;
  if (arg) {
    if (!/^\d+$/.test(arg)) {
      return ctx.reply(`Format: ${htmlCode("/cek_bersihkan")} atau ${htmlCode("/cek_bersihkan 15")} (menit)`, { parse_mode: "HTML" });
    }
    olderThanMinutes = Number(arg);
    if (!Number.isSafeInteger(olderThanMinutes) || olderThanMinutes < 1 || olderThanMinutes > 43200) {
      return ctx.reply("Jumlah menit harus antara 1 sampai 43200.");
    }
  }
  try {
    const { data, error } = await db.rpc("gtc_cleanup_stale_pending_checks", {
      p_older_than_minutes: olderThanMinutes
    });
    if (error || !data || typeof data !== "object") {
      console.error("Cleanup stale pending checks failed:", error);
      return ctx.reply("❌ Gagal membersihkan antrean lama. Pastikan migrasi SQL terbaru sudah dijalankan.");
    }
    const result = data as {
      cancelled_count?: number;
      items?: Array<{ id?: string; telegram_id?: number; phone_e164?: string }>;
    };
    const count = Number(result.cancelled_count ?? 0);
    if (count === 0) {
      return ctx.reply(`✅ Tidak ada antrean cek lama (> ${olderThanMinutes} menit) yang nyangkut.`);
    }
    const items = Array.isArray(result.items) ? result.items : [];
    let notified = 0;
    for (const item of items.slice(0, 25)) {
      const uid = Number(item.telegram_id);
      if (Number.isSafeInteger(uid) && uid > 0) {
        try {
          await bot.api.sendMessage(
            uid,
            `ℹ️ Permintaan cek nomor lama Anda (${item.phone_e164 ?? "-"}) telah dibatalkan otomatis karena tidak selesai diproses.\nSaldo/kuota Anda tidak dipotong. Silakan kirim nomor lagi jika masih ingin mengecek.`
          );
          notified += 1;
        } catch { /* ignore blocked users */ }
      }
    }
    return ctx.reply(
      `🧹 <b>ANTREAN LAMA DIBERSIHKAN</b>\n\n` +
        `• Dibatalkan: <b>${count}</b> permintaan (> ${olderThanMinutes} menit, 0 biaya)\n` +
        `• Notifikasi terkirim ke user: ${notified}`,
      { parse_mode: "HTML" }
    );
  } catch (error) {
    console.error("cek_bersihkan error:", error);
    return ctx.reply("❌ Gagal membersihkan antrean lama.");
  }
});

bot.command("cek_pending", async (ctx) => {
  if (adminId === null || ctx.from?.id !== adminId) return;
  const { data, error } = await db.from("gtc_manual_checks")
    .select("id,telegram_id,phone_e164,created_at").eq("status", "pending")
    .order("created_at", { ascending: true }).limit(10);
  if (error) return ctx.reply("⚠️ Gagal membaca antrean.");
  if (!data?.length) return ctx.reply("Tidak ada antrean cek nomor.");
  for (const item of data) {
    await ctx.reply(
      `ID: ${htmlCode(item.id)}\n` +
        `User: ${htmlCode(item.telegram_id)}\n` +
        `Nomor: ${htmlCode(item.phone_e164)}\n` +
        `Cek otomatis: ${htmlCode(`/cek_selesai ${item.id} HASIL`)}\n` +
        `Manual: ${htmlCode(`/cek_selesai ${item.id} `)} diikuti teks hasil asli.\n` +
        `Batalkan: ${htmlCode(`/cek_batal ${item.id}`)}`,
      { parse_mode: "HTML" }
    );
  }
});

bot.command("cek_total", async (ctx) => {
  if (adminId === null || ctx.from?.id !== adminId) return;
  const userArg = ctx.match.trim();
  let telegramId: number | null = null;
  if (userArg) {
    if (!/^\d+$/.test(userArg)) return ctx.reply("Format: /cek_total atau /cek_total ID_TELEGRAM");
    telegramId = Number(userArg);
    if (!Number.isSafeInteger(telegramId) || telegramId <= 0) return ctx.reply("ID Telegram tidak valid.");
  }

  const { data, error } = await db.rpc("gtc_admin_check_usage_stats", { p_telegram_id: telegramId });
  if (error || !data || typeof data !== "object") {
    console.error("Admin check usage stats query failed", error);
    return ctx.reply("⚠️ Gagal membaca statistik cek. Pastikan migrasi statistik sudah dijalankan di Supabase.");
  }

  const stats = data as Record<string, unknown>;
  const month = String(stats.month ?? "bulan ini");
  const completed = Number(stats.total_completed ?? 0);
  const completedMonth = Number(stats.month_completed ?? 0);
  const pending = Number(stats.pending ?? 0);
  const cancelled = Number(stats.cancelled ?? 0);
  const uniqueUsers = Number(stats.unique_users ?? 0);
  const lines = [
    telegramId === null ? "📊 <b>RINGKASAN CEK NOMOR</b>" : `📊 <b>STATISTIK USER</b> ${htmlCode(telegramId)}`,
    `Berhasil total: ${completed}`,
    `Berhasil bulan ${escapeHtml(month)}: ${completedMonth}`,
    `Masih pending: ${pending}`,
    `Dibatalkan: ${cancelled}`
  ];
  if (telegramId === null) {
    lines.push(`Pengguna unik dengan cek berhasil: ${uniqueUsers}`);
    const topUsers = Array.isArray(stats.top_users) ? stats.top_users : [];
    if (topUsers.length) {
      lines.push("", "10 pengguna terbanyak:");
      for (const value of topUsers) {
        if (!value || typeof value !== "object") continue;
        const user = value as Record<string, unknown>;
        lines.push(`• ${htmlCode(user.telegram_id)} — ${Number(user.completed_count)} cek`);
      }
    }
    lines.push("", `Cek satu pengguna: ${htmlCode("/cek_total ID_TELEGRAM")}`);
  }
  return ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
});

bot.command("cek_selesai", async (ctx) => {
  if (adminId === null || ctx.from?.id !== adminId) return;
  const match = /^(\S+)\s+([\s\S]+)$/.exec(ctx.match.trim());
  if (!match) return ctx.reply("Format: /cek_selesai UUID hasil_pengecekan");
  const [, id, result] = match;
  if (!/^[0-9a-f-]{36}$/i.test(id) || result.length > 2500) return ctx.reply("ID tidak valid atau hasil terlalu panjang (maks. 2500 karakter).");

  // The admin notification uses HASIL as an action marker for pending requests.
  // For completed requests, retain the existing delivery-retry behavior below.
  if (result.trim().toUpperCase() === "HASIL") {
    const { data: check, error: checkError } = await db.from("gtc_manual_checks")
      .select("telegram_id,status").eq("id", id).maybeSingle();
    if (checkError) {
      console.error("Automatic check request lookup failed", checkError);
      return ctx.reply("⚠️ Gagal membaca permintaan dari database.");
    }
    if (!check) return ctx.reply("⚠️ Permintaan tidak ditemukan.");
    if (check.status === "pending") {
      const mode = process.env.CHECK_AUTOMATION_MODE;
      if (mode !== "admin" && mode !== "all") {
        return ctx.reply("⚠️ Cek otomatis belum aktif. Atur CHECK_AUTOMATION_MODE ke admin atau all di Vercel, lalu redeploy.");
      }
      if (mode === "admin" && Number(check.telegram_id) !== adminId) {
        return ctx.reply("⚠️ Mode admin hanya mengotomatisasi permintaan milik admin. Gunakan mode all untuk semua pengguna.");
      }

      const { data: queued, error: queueError } = await db.rpc("gtc_queue_auto_check", { p_id: id });
      if (queueError) {
        console.error("Automatic check enqueue failed", queueError);
        return ctx.reply("⚠️ Gagal memasukkan permintaan ke antrean otomatis. Periksa database/log.");
      }
      if (!queued) return ctx.reply("ℹ️ Permintaan tidak lagi pending, jadi tidak dimasukkan ke antrean.");
      const { data: job, error: jobError } = await db.from("gtc_auto_jobs")
        .select("state,attempts,last_error").eq("request_id", id).maybeSingle();
      if (jobError || !job) {
        console.error("Automatic check queue state could not be read", jobError);
        return ctx.reply("✅ Permintaan dicatat untuk cek otomatis, tetapi status antrean belum bisa dibaca. Periksa status worker/log.");
      }
      if (job.state === "manual") {
        if (job.last_error === "empty_result") {
          const { data: outcome, error: emptyResultError } = await db.rpc("gtc_complete_empty_auto_check_no_charge", { p_id: id });
          if (emptyResultError) {
            console.error("Empty automatic result could not be finalized", emptyResultError);
            return ctx.reply("⚠️ Hasil kosong tercatat, tetapi database belum bisa menutup permintaan tanpa biaya. Periksa database/log.");
          }
          if (!['completed', 'already_completed'].includes(String(outcome?.status))) {
            return ctx.reply(`⚠️ Hasil kosong tidak dapat difinalisasi (status: ${String(outcome?.status ?? "unknown")}).`);
          }
          try { await recordCompletedCheckAndNotify(db, id, async (text) => { await bot.api.sendMessage(adminId, text); }); }
          catch { console.error("Monthly check usage alert failed after empty result finalization"); }
          return ctx.reply("✅ Cek otomatis selesai. GetContact tidak mengembalikan tag; permintaan ditutup tanpa memotong saldo atau kuota. Hasil akan dikirim oleh worker.");
        }
        return ctx.reply(`⚠️ Worker sebelumnya mengembalikan permintaan ke pemeriksaan manual (${job.last_error ?? "provider"}). Bot belum memperoleh hasil, jadi tidak ada biaya dipotong.`);
      }
      if (job.state === "done") {
        return ctx.reply("ℹ️ Worker sudah menyelesaikan permintaan ini; periksa status hasilnya sebelum mengirim perintah lagi.");
      }
      return ctx.reply(`✅ Permintaan masuk antrean cek otomatis (status: ${job.state}). Worker akan memprosesnya pada tick berikutnya; jangan kirim perintah ini berulang kali.`);
    }
    if (check.status !== "completed") {
      return ctx.reply(`ℹ️ Permintaan berstatus ${check.status}; tidak dapat dimasukkan ke antrean otomatis.`);
    }
  }

  const { data: outcome, error } = await db.rpc("gtc_finish_manual_check", { p_id: id, p_result: result });
  if (error) { console.error("Finish check failed", error); return ctx.reply("⚠️ Gagal menyelesaikan cek. Periksa database/log."); }
  const status = String(outcome?.status ?? "unknown");
  if (status === "insufficient") {
    const { data: pending } = await db.from("gtc_manual_checks").select("telegram_id")
      .eq("id", id).eq("status", "pending").maybeSingle();
    if (pending) {
      try {
        await bot.api.sendMessage(Number(pending.telegram_id),
          `⚠️ Permintaan cek ${id} belum dapat diselesaikan karena saldo/kuota tidak cukup.\n` +
          "Belum ada biaya yang dipotong dan permintaan masih menunggu. Silakan top up atau gunakan kuota gratis, lalu hubungi admin untuk melanjutkan.");
      } catch (e) { console.error("Insufficient-balance notice failed", e); }
    }
    return ctx.reply("⚠️ Saldo/kuota pengguna tidak cukup. Tidak ada biaya dan permintaan tetap pending. Pengguna sudah diberi tahu untuk top up/kuota gratis; setelah itu kirim ulang hasil cek yang sebenarnya.");
  }
  if (status !== "completed" && status !== "already_completed") return ctx.reply(`⚠️ Status: ${status}`);
  if (outcome?.referral_bonus === true) {
    const referrerId = Number(outcome.referrer_telegram_id);
    if (Number.isSafeInteger(referrerId) && referrerId > 0) {
      try {
        await bot.api.sendMessage(
          referrerId,
          "🎁 Bonus referral masuk! Pengguna baru yang kamu undang telah menyelesaikan cek pertamanya. Kamu mendapat 1 kuota cek gratis."
        );
      } catch { console.error("Referral bonus was credited, but its notification could not be delivered"); }
    }
  }
  const { data: item, error: lookupError } = await db.from("gtc_manual_checks")
    .select("telegram_id,phone_e164,result_text,delivery_status")
    .eq("id", id).single();
  if (lookupError || !item) return ctx.reply("⚠️ Selesai di database, tetapi data pengiriman tidak terbaca.");
  if (adminId !== null) {
    try {
      await recordCompletedCheckAndNotify(db, id, async (text) => { await bot.api.sendMessage(adminId, text); });
    } catch (e) {
      // Usage alerts are best effort and must never block an already completed result.
      console.error("Monthly check usage alert failed", e);
    }
  }
  if (item.delivery_status === "sent") return ctx.reply("ℹ️ Hasil sudah pernah dikirim. Tidak ada potongan kedua.");
  try {
    await bot.api.sendMessage(
      Number(item.telegram_id),
      `✅ HASIL CEK NOMOR\nNomor: ${item.phone_e164}\n\n${item.result_text}\n\nBiaya telah diproses.`,
      {
        link_preview_options: { is_disabled: true },
        reply_markup: RESULT_QUICK_ACTIONS_KEYBOARD
      }
    );
    await db.from("gtc_manual_checks").update({ delivery_status: "sent" }).eq("id", id).eq("delivery_status", "pending");
    await ctx.reply("✅ Hasil terkirim. Pemotongan dilakukan sekali saja.");
  } catch (e) { console.error("Check result notification failed", e); await ctx.reply(`⚠️ Biaya sudah diproses, tetapi pengiriman gagal. Ulangi /cek_selesai ${id} HASIL untuk mengirim ulang tanpa potongan baru.`); }
});

bot.command("cek_batal", async (ctx) => {
  if (adminId === null || ctx.from?.id !== adminId) return;
  const id = ctx.match.trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) return ctx.reply("Format: /cek_batal UUID");
  const { data, error } = await db.from("gtc_manual_checks").update({ status: "cancelled" })
    .eq("id", id).eq("status", "pending").select("telegram_id");
  if (error) return ctx.reply("⚠️ Gagal membatalkan permintaan.");
  if (!data?.length) return ctx.reply("ℹ️ Permintaan tidak pending atau sudah selesai.");
  await ctx.reply("✅ Permintaan dibatalkan tanpa biaya.");
  try { await bot.api.sendMessage(Number(data[0].telegram_id), `⚠️ Permintaan cek ${id} dibatalkan. Tidak ada biaya.`); }
  catch (e) { console.error("Cancellation notification failed", e); }
});

// ADMIN-ONLY CONNECTION TEST. No billing or public lookup is enabled yet.
// Test only a phone number you own or have permission to check.
bot.command("gtctest", async (ctx) => {
  if (adminId === null || ctx.from?.id !== adminId) return;
  const phone = ctx.match.trim();
  if (!phone) return ctx.reply("Format: /gtctest 08xxxxxxxxxx (nomor milik sendiri)");
  try {
    const result = await searchGetcontact(phone);
    // Do not dump sensitive third-party contact tags or tokens into Telegram/logs.
    const status = typeof result.status === "string" ? result.status : "tidak tersedia";
    const fields = Object.keys(result).filter(k => !/token|secret|key/i.test(k)).slice(0, 12).join(", ");
    await ctx.reply(`✅ Koneksi GetContact mendapat respons JSON.\nStatus: ${status}\nField: ${fields}\n\nBelum ada pemotongan saldo.`);
  } catch (error) {
    console.error("GetContact test failed:", error instanceof Error ? error.message : "Unknown error");
    await ctx.reply(`❌ Uji GetContact gagal: ${error instanceof Error ? error.message : "Kesalahan tidak diketahui"}\nSaldo tidak dipotong.`);
  }
});

// Admin-only validation of tag retrieval. Does not enqueue or debit any wallet.
bot.command("gtctags", async (ctx) => {
  if (adminId === null || ctx.from?.id !== adminId) return;
  if (!ctx.match.trim()) return ctx.reply("Format: /gtctags 08xxxxxxxxxx (nomor sendiri/berizin)");
  try {
    const result = await getGetcontactTags(ctx.match.trim());
    await ctx.reply(`✅ Daftar tag berhasil diterima dan formatnya valid.\nJumlah tag: ${result.tags.length}\nIsi tag tidak ditampilkan pada uji ini.\nTidak ada pemotongan saldo.`);
  } catch (error) {
    console.error("GetContact tag test failed:", error instanceof Error ? error.message : "Unknown error");
    await ctx.reply(`❌ Uji tag gagal: ${error instanceof Error ? error.message : "Kesalahan tidak diketahui"}\nSaldo tidak dipotong.`);
  }
});

// ==========================================
// 11. PROSES TOP UP
// ==========================================

async function processTopup(
  ctx: any,
  amount: number
) {
  const provider = (process.env.PAYMENT_PROVIDER ?? "").trim().toLowerCase();

  if (provider === "cashi") {
    if (
      !Number.isSafeInteger(amount) ||
      amount < CASHI_MIN_AMOUNT_IDR ||
      amount > CASHI_MAX_AMOUNT_IDR
    ) {
      return ctx.reply(
        `❌ Nominal top up Cashi.id harus ${formatRp(CASHI_MIN_AMOUNT_IDR)} sampai ${formatRp(CASHI_MAX_AMOUNT_IDR)}.`
      );
    }

    await register(ctx.from);
    try {
      const { data: activeRows, error: activeError } = await db
        .from("gtc_cashi_payments")
        .select(CASHI_PAYMENT_SELECT)
        .eq("telegram_id", ctx.from.id)
        .eq("status", "pending")
        .order("created_at", { ascending: false })
        .limit(1);
      if (activeError) throw activeError;

      if (activeRows?.length) {
        const existing = activeRows[0] as CashiPaymentRow;
        const expiryMs = Date.parse(existing.expires_at);
        if (Number.isFinite(expiryMs) && Date.now() >= expiryMs) {
          const outcome = await reconcileCashiPayment(
            {
              db,
              checkStatus: checkCashiStatus,
              messenger: botTelegramMessenger,
              adminId
            },
            existing,
            "user_button"
          );
          if (outcome.outcome === "credited") {
            await ctx.reply(
              buildCashiCreditReceiptMessage({
                amountIdr: outcome.amountIdr,
                totalAmount: outcome.totalAmount,
                orderId: existing.order_id,
                balanceIdr: outcome.balanceIdr
              }),
              { parse_mode: "HTML" }
            );
            return;
          }
          if (outcome.outcome === "provider_error") {
            await ctx.reply("⚠️ Sedang memeriksa status tagihan sebelumnya. Coba lagi beberapa detik lagi.");
            return;
          }
        } else {
          const remaining = getRemainingMinutes(expiryMs);
          await ctx.reply(
            `ℹ️ <b>Kamu masih punya tagihan top up yang aktif.</b>\n\n` +
              `💵 Nominal saldo: ${escapeHtml(formatRp(Number(existing.amount_idr)))}\n` +
              `💰 Total bayar: ${escapeHtml(formatRp(Number(existing.total_amount)))}\n` +
              `🆔 Order ID: ${htmlCode(existing.order_id)}\n` +
              `⏳ Sisa waktu: ~${remaining} menit\n\n` +
              `Silakan bayar QRIS sebelumnya, tekan 🔄 Cek Status, atau batalkan dulu jika ingin ganti nominal.`,
            {
              parse_mode: "HTML",
              reply_markup: new InlineKeyboard()
                .text("🔄 Cek Status", `cashi_check_${existing.order_id}`)
                .text("❌ Batalkan", `cashi_cancel_${existing.order_id}`)
            }
          );
          return;
        }
      }

      const orderId = `GTC-${ctx.from.id}-${Date.now()}`;
      const payment = await createCashiPayment({ amount, orderId });
      const { error: insertError } = await db.from("gtc_cashi_payments").insert({
        order_id: payment.orderId,
        payment_id: payment.paymentId,
        telegram_id: ctx.from.id,
        amount_idr: payment.baseAmount,
        request_amount: payment.requestAmount,
        total_amount: payment.totalAmount,
        fee_idr: payment.feeAndUnique,
        status: "pending",
        expires_at: payment.expiresAt.toISOString()
      });
      if (insertError) throw insertError;

      const sentMsg = await ctx.replyWithPhoto(new InputFile(payment.qrBuffer, "cashi-qris.png"), {
        caption: buildCashiQrCaption({
          amountIdr: payment.baseAmount,
          feeIdr: payment.feeAndUnique,
          totalAmount: payment.totalAmount,
          orderId: payment.orderId,
          expiresAt: payment.expiresAt
        }),
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard()
          .text("🔄 Cek Status", `cashi_check_${payment.orderId}`)
          .text("❌ Batalkan", `cashi_cancel_${payment.orderId}`)
      });
      if (sentMsg?.message_id) {
        const { error: msgUpdateError } = await db
          .from("gtc_cashi_payments")
          .update({ qr_message_id: sentMsg.message_id })
          .eq("order_id", payment.orderId);
        if (msgUpdateError) console.error("Could not store Cashi QR message ID:", msgUpdateError);
      }
    } catch (error) {
      console.error("Cashi topup error:", error);
      await ctx.reply("❌ Gagal membuat QRIS Cashi.id. Coba lagi nanti atau hubungi admin.");
    }
    return;
  }

  if (
    !Number.isSafeInteger(amount) ||
    amount < 1000 ||
    amount > 1000000
  ) {
    return ctx.reply(
      "❌ Nominal harus Rp1.000 sampai Rp1.000.000."
    );
  }

  if (provider === "sibagi") {
    await register(ctx.from);
    try {
      const { data: activeRows, error: activeError } = await db
        .from("gtc_sibagi_payments")
        .select(SIBAGI_PAYMENT_SELECT)
        .eq("telegram_id", ctx.from.id)
        .eq("status", "pending")
        .order("created_at", { ascending: false })
        .limit(1);
      if (activeError) throw activeError;

      if (activeRows?.length) {
        const existing = activeRows[0] as SibagiPaymentRow;
        const expiryMs = getEffectiveExpiryMs(existing);
        if (Number.isFinite(expiryMs) && Date.now() >= expiryMs) {
          const outcome = await reconcileSibagiPayment(
            {
              db,
              getPaymentStatus: getSibagiPaymentStatus,
              messenger: botTelegramMessenger,
              adminId,
              autoCreditMaxIdr: getSibagiAutoCreditMaxIdr()
            },
            existing,
            "user_button"
          );
          if (outcome.outcome === "credited") {
            await ctx.reply(
              buildCreditReceiptMessage({
                amountIdr: outcome.amountIdr,
                totalAmount: outcome.totalAmount,
                paymentId: existing.payment_id,
                balanceIdr: outcome.balanceIdr
              }),
              { parse_mode: "HTML" }
            );
            return;
          }
          if (outcome.outcome === "review") {
            await ctx.reply(
              `✅ Pembayaran tagihan sebelumnya (${htmlCode(existing.payment_id)}) sudah terdeteksi dan sedang diproses/diverifikasi. Tidak perlu membuat top up baru.`,
              { parse_mode: "HTML" }
            );
            return;
          }
          if (outcome.outcome === "provider_error") {
            await ctx.reply("⚠️ Sedang memeriksa status tagihan sebelumnya. Coba lagi beberapa detik lagi.");
            return;
          }
        } else {
          const remaining = getRemainingMinutes(expiryMs);
          await ctx.reply(
            `ℹ️ <b>Kamu masih punya tagihan top up yang aktif.</b>\n\n` +
              `💵 Nominal saldo: ${escapeHtml(formatRp(Number(existing.amount_idr)))}\n` +
              `💰 Total bayar: ${escapeHtml(formatRp(Number(existing.total_amount)))}\n` +
              `🆔 ID: ${htmlCode(existing.payment_id)}\n` +
              `⏳ Sisa waktu: ~${remaining} menit\n\n` +
              `Silakan bayar QRIS sebelumnya, tekan 🔄 Cek Status, atau batalkan dulu jika ingin ganti nominal.`,
            {
              parse_mode: "HTML",
              reply_markup: new InlineKeyboard()
                .text("🔄 Cek Status", `sibagi_check_${existing.payment_id}`)
                .text("❌ Batalkan", `sibagi_cancel_${existing.payment_id}`)
            }
          );
          return;
        }
      }

      const nowMs = Date.now();
      const invoice = `GTC-${ctx.from.id}-${nowMs}`;
      const payment = await createSibagiPayment(amount, ctx.from.first_name || "User", invoice);
      const botExpiresAt = computeBotExpiresAt(nowMs, payment.expiredAt);
      // Persist the invoice before exposing it to the user. Do not credit here.
      const { error } = await db.from("gtc_sibagi_payments").insert({
        telegram_id: ctx.from.id,
        invoice_code: invoice,
        payment_id: payment.paymentId,
        amount_idr: amount,
        total_amount: payment.totalAmount,
        expires_at: payment.expiredAt,
        bot_expires_at: botExpiresAt.toISOString(),
        status: "pending"
      });
      if (error) throw error;
      const qr = await QRCode.toBuffer(payment.qrValue, { width: 400, margin: 2 });
      const sentMsg = await ctx.replyWithPhoto(new InputFile(qr, "sibagi-qris.png"), {
        caption: buildSibagiQrCaption({
          amountIdr: amount,
          totalAmount: payment.totalAmount,
          paymentId: payment.paymentId,
          botExpiresAt
        }),
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard()
          .text("🔄 Cek Status", `sibagi_check_${payment.paymentId}`)
          .text("❌ Batalkan", `sibagi_cancel_${payment.paymentId}`)
      });
      if (sentMsg?.message_id) {
        const { error: msgUpdateError } = await db
          .from("gtc_sibagi_payments")
          .update({ qr_message_id: sentMsg.message_id })
          .eq("payment_id", payment.paymentId);
        if (msgUpdateError) console.error("Could not store QR message ID:", msgUpdateError);
      }
    } catch (error) {
      console.error("Sibagi topup error:", error);
      await ctx.reply("❌ Gagal membuat QRIS Sibagi. Coba lagi nanti atau hubungi admin.");
    }
    return;
  }

  const rawQris = process.env.QRIS_RAW_STRING;

  if (!rawQris) {
    return ctx.reply(
      "❌ QRIS belum dikonfigurasi admin."
    );
  }

  await register(ctx.from);

  const { data, error } = await db.rpc(
    "gtc_create_topup",
    {
      p_telegram_id: ctx.from.id,
      p_amount: amount
    }
  );

  if (error || !data) {
    console.error("Topup error:", error);

    return ctx.reply(
      "❌ Gagal membuat tagihan pembayaran."
    );
  }

  try {
    const total = Number(data.total_amount);
    const uniqueCode = Number(data.unique_code);

    const payload = dynamicQris(
      rawQris,
      total
    );

    const qrUrl =
      "https://api.qrserver.com/v1/create-qr-code/" +
      "?size=350x350&data=" +
      encodeURIComponent(payload);

    await ctx.replyWithPhoto(qrUrl, {
      caption:
        "💳 TOP UP QRIS\n\n" +
        "💵 Nominal: " +
        formatRp(amount) +
        "\n" +
        "🔢 Kode unik: " +
        formatRp(uniqueCode) +
        "\n" +
        "💰 TOTAL BAYAR: " +
        formatRp(total) +
        "\n\n" +
        "⏳ Berlaku 5 menit.\n\n" +
        "⚠️ Bayar tepat sesuai total tagihan.\n" +
        "Saldo akan masuk setelah pembayaran terverifikasi."
    });
  } catch (error) {
    console.error("QRIS error:", error);

    await ctx.reply(
      "❌ Gagal membuat gambar QRIS. Hubungi admin."
    );
  }
}

// ==========================================
// 12. MENU TOP UP
// ==========================================

bot.callbackQuery(/^cashi_check_(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const orderId = ctx.match[1];
  const { data: row, error } = await db
    .from("gtc_cashi_payments")
    .select(CASHI_PAYMENT_SELECT)
    .eq("order_id", orderId)
    .eq("telegram_id", ctx.from.id)
    .maybeSingle();
  if (error) {
    console.error("Cashi invoice lookup error:", error);
    return ctx.reply("⚠️ Database sedang bermasalah. Coba lagi nanti.");
  }
  if (!row) return ctx.reply("❌ Tagihan tidak ditemukan.");
  const invoice = row as CashiPaymentRow;
  if (invoice.status === "credited") {
    return ctx.reply(`✅ Saldo top up ${formatRp(Number(invoice.amount_idr))} sudah masuk ke akunmu.`);
  }
  if (invoice.status === "expired") {
    return ctx.reply(buildCashiExpiredMessage(orderId), { parse_mode: "HTML" });
  }
  if (invoice.status === "cancelled") {
    return ctx.reply("ℹ️ Top up ini sudah dibatalkan. Silakan buat top up baru lewat menu 💳 Top Up.");
  }

  const nowMs = Date.now();
  const expiryMs = Date.parse(invoice.expires_at);
  const lastPolledMs = invoice.last_polled_at ? Date.parse(invoice.last_polled_at) : Number.NaN;
  if (
    Number.isFinite(lastPolledMs) &&
    nowMs - lastPolledMs < CASHI_USER_CHECK_COOLDOWN_MS &&
    (!Number.isFinite(expiryMs) || nowMs < expiryMs)
  ) {
    const remaining = getRemainingMinutes(expiryMs, nowMs);
    return ctx.reply(`⏳ Tunggu beberapa detik sebelum mengecek lagi.\nSisa waktu QRIS: ~${remaining} menit.`);
  }

  try {
    const outcome = await reconcileCashiPayment(
      {
        db,
        checkStatus: checkCashiStatus,
        messenger: botTelegramMessenger,
        adminId
      },
      invoice,
      "user_button"
    );
    switch (outcome.outcome) {
      case "credited":
        return ctx.reply(
          buildCashiCreditReceiptMessage({
            amountIdr: outcome.amountIdr,
            totalAmount: outcome.totalAmount,
            orderId,
            balanceIdr: outcome.balanceIdr
          }),
          { parse_mode: "HTML" }
        );
      case "already_credited":
        return ctx.reply(`✅ Saldo top up ${formatRp(outcome.amountIdr)} sudah masuk ke akunmu.`);
      case "expired":
        return ctx.reply(buildCashiExpiredMessage(orderId), { parse_mode: "HTML" });
      case "mismatch":
        return ctx.reply("⚠️ Data pembayaran tidak cocok. Hubungi admin dan jangan membayar ulang.");
      case "provider_error":
        return ctx.reply("⚠️ Belum bisa memeriksa status Cashi.id saat ini. Coba lagi beberapa detik lagi.");
      case "not_found":
        return ctx.reply("❌ Tagihan tidak ditemukan.");
      case "pending":
        return ctx.reply(
          `⏳ Pembayaran belum terdeteksi.\n` +
            `Sisa waktu QRIS: ~${outcome.remainingMinutes} menit.\n\n` +
            `Jika baru saja membayar, tunggu beberapa detik — saldo akan masuk otomatis (atau tekan 🔄 Cek Status lagi).`
        );
    }
  } catch (err) {
    console.error("Cashi status check error:", err);
    return ctx.reply("⚠️ Belum bisa memeriksa status Cashi.id saat ini.");
  }
});

bot.callbackQuery(/^cashi_cancel_(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const orderId = ctx.match[1];
  const { data: row, error } = await db
    .from("gtc_cashi_payments")
    .select(CASHI_PAYMENT_SELECT)
    .eq("order_id", orderId)
    .eq("telegram_id", ctx.from.id)
    .maybeSingle();
  if (error) {
    console.error("Cashi cancel lookup error:", error);
    return ctx.reply("⚠️ Database sedang bermasalah. Coba lagi nanti.");
  }
  if (!row) return ctx.reply("❌ Tagihan tidak ditemukan.");
  const invoice = row as CashiPaymentRow;
  if (invoice.status === "credited") {
    return ctx.reply(`✅ Top up ${formatRp(Number(invoice.amount_idr))} sudah lunas dan masuk ke saldo, jadi tidak bisa dibatalkan.`);
  }
  if (invoice.status === "cancelled") {
    return ctx.reply("ℹ️ Top up ini sudah dibatalkan sebelumnya.");
  }
  if (invoice.status === "expired") {
    return ctx.reply("⌛ Top up ini sudah hangus. Silakan buat top up baru lewat menu 💳 Top Up.");
  }

  // Safety check: jika user terlanjur membayar sebelum klik Batalkan, kreditkan saldo.
  try {
    const statusRes = await checkCashiStatus(orderId, { timeoutMs: 6000 });
    if (statusRes.isPaid) {
      const outcome = await reconcileCashiPayment(
        {
          db,
          checkStatus: async () => statusRes,
          messenger: botTelegramMessenger,
          adminId
        },
        invoice,
        "user_button"
      );
      if (outcome.outcome === "credited") {
        return ctx.reply(
          buildCashiCreditReceiptMessage({
            amountIdr: outcome.amountIdr,
            totalAmount: outcome.totalAmount,
            orderId,
            balanceIdr: outcome.balanceIdr
          }),
          { parse_mode: "HTML" }
        );
      }
      return ctx.reply(`✅ Pembayaran untuk tagihan ini sudah masuk ke saldo. Tidak dibatalkan.`);
    }
  } catch {
    // Izinkan pembatalan jika endpoint status sementara lambat dan user memang meminta batal.
  }

  const { data: cancelled, error: cancelError } = await db
    .from("gtc_cashi_payments")
    .update({ status: "cancelled", last_polled_at: new Date().toISOString() })
    .eq("order_id", orderId)
    .eq("status", "pending")
    .select("order_id");
  if (cancelError) {
    console.error("Cashi cancel update error:", cancelError);
    return ctx.reply("⚠️ Gagal membatalkan top up. Coba lagi.");
  }
  if (!cancelled?.length) {
    return ctx.reply("ℹ️ Status tagihan sudah berubah. Tekan 🔄 Cek Status atau cek saldo Anda.");
  }
  await deleteQrMessageSafely(botTelegramMessenger, ctx.from.id, invoice.qr_message_id);
  return ctx.reply(
    `❌ Top up ${escapeHtml(formatRp(Number(invoice.amount_idr)))} (${htmlCode(orderId)}) telah dibatalkan.\n` +
      `Jangan membayar menggunakan QRIS sebelumnya. Silakan buat top up baru lewat menu 💳 Top Up.`,
    { parse_mode: "HTML" }
  );
});

bot.command("cashi_log", async (ctx) => {
  if (!isBotAdmin(ctx.from?.id) || ctx.chat?.type !== "private") {
    return ctx.reply("⛔ Perintah ini khusus admin di chat pribadi dengan bot.");
  }
  const arg = ctx.match.trim();
  let query = db
    .from("gtc_cashi_payments")
    .select(CASHI_PAYMENT_SELECT)
    .order("created_at", { ascending: false })
    .limit(10);

  let filterLabel: string | undefined;
  if (arg) {
    if (/^\d{5,20}$/.test(arg)) {
      query = query.eq("telegram_id", Number(arg));
      filterLabel = `User ${arg}`;
    } else if (/^[a-zA-Z0-9_-]{1,128}$/.test(arg)) {
      query = query.eq("order_id", arg);
      filterLabel = `Order ${arg}`;
    } else {
      return ctx.reply("Format: /cashi_log, /cashi_log ID_USER, atau /cashi_log ORDER_ID");
    }
  }

  const { data, error } = await query;
  if (error) {
    console.error("Cashi log lookup error:", error);
    return ctx.reply("❌ Gagal membaca log Cashi.id. Pastikan migrasi SQL Cashi sudah dijalankan.");
  }
  return ctx.reply(formatCashiLogMessage((data ?? []) as CashiPaymentRow[], filterLabel), { parse_mode: "HTML" });
});

bot.callbackQuery(/^sibagi_check_(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const paymentId = ctx.match[1];
  const { data: row, error } = await db.from("gtc_sibagi_payments")
    .select(SIBAGI_PAYMENT_SELECT)
    .eq("payment_id", paymentId).eq("telegram_id", ctx.from.id).maybeSingle();
  if (error) {
    console.error("Sibagi invoice lookup error:", error);
    return ctx.reply("⚠️ Database sedang bermasalah. Coba lagi nanti.");
  }
  if (!row) return ctx.reply("❌ Tagihan tidak ditemukan.");
  const invoice = row as SibagiPaymentRow;
  if (invoice.status === "credited") {
    return ctx.reply(`✅ Saldo top up ${formatRp(Number(invoice.amount_idr))} sudah masuk ke akunmu.`);
  }
  if (invoice.status === "expired") {
    return ctx.reply(buildExpiredMessage(paymentId), { parse_mode: "HTML" });
  }
  if (invoice.status === "cancelled") {
    return ctx.reply("ℹ️ Top up ini sudah dibatalkan. Silakan buat top up baru lewat menu 💳 Top Up.");
  }
  if (invoice.status === "review") {
    if (invoice.review_reason === "auto_credit_in_progress") {
      return ctx.reply("⏳ Pembayaran sudah terdeteksi dan sedang diproses masuk ke saldo. Tunggu sebentar lalu cek saldo.");
    }
    return ctx.reply("✅ Pembayaran sudah terdeteksi dan sedang menunggu verifikasi admin. Tidak perlu membayar ulang.");
  }

  const nowMs = Date.now();
  const expiryMs = getEffectiveExpiryMs(invoice);
  const lastPolledMs = invoice.last_polled_at ? Date.parse(invoice.last_polled_at) : Number.NaN;
  if (
    Number.isFinite(lastPolledMs) &&
    nowMs - lastPolledMs < SIBAGI_USER_CHECK_COOLDOWN_MS &&
    (!Number.isFinite(expiryMs) || nowMs < expiryMs)
  ) {
    const remaining = getRemainingMinutes(expiryMs, nowMs);
    return ctx.reply(`⏳ Tunggu beberapa detik sebelum mengecek lagi.\nSisa waktu QRIS: ~${remaining} menit.`);
  }

  try {
    const outcome = await reconcileSibagiPayment(
      {
        db,
        getPaymentStatus: getSibagiPaymentStatus,
        messenger: botTelegramMessenger,
        adminId,
        autoCreditMaxIdr: getSibagiAutoCreditMaxIdr()
      },
      invoice,
      "user_button"
    );
    switch (outcome.outcome) {
      case "credited":
        return ctx.reply(
          buildCreditReceiptMessage({
            amountIdr: outcome.amountIdr,
            totalAmount: outcome.totalAmount,
            paymentId,
            balanceIdr: outcome.balanceIdr
          }),
          { parse_mode: "HTML" }
        );
      case "already_credited":
        return ctx.reply(`✅ Saldo top up ${formatRp(outcome.amountIdr)} sudah masuk ke akunmu.`);
      case "review":
        if (outcome.reason === "amount_over_limit") {
          return ctx.reply(
            `✅ Pembayaran ${formatRp(Number(invoice.amount_idr))} sudah terdeteksi.\n` +
              `Karena nominal di atas batas otomatis (${formatRp(getSibagiAutoCreditMaxIdr())}), transaksi menunggu verifikasi cepat admin. Jangan membayar ulang.`
          );
        }
        if (outcome.reason === "in_progress") {
          return ctx.reply("⏳ Pembayaran sudah terdeteksi dan sedang diproses masuk ke saldo. Tunggu sebentar lalu cek saldo.");
        }
        return ctx.reply("✅ Pembayaran sudah terdeteksi dan sedang diteruskan ke admin untuk konfirmasi saldo. Jangan membayar ulang.");
      case "expired":
        return ctx.reply(buildExpiredMessage(paymentId), { parse_mode: "HTML" });
      case "cancelled":
        return ctx.reply("ℹ️ Top up ini sudah dibatalkan. Silakan buat top up baru lewat menu 💳 Top Up.");
      case "mismatch":
        return ctx.reply("⚠️ Data pembayaran tidak cocok. Hubungi admin dan jangan membayar ulang.");
      case "provider_error":
        return ctx.reply("⚠️ Belum bisa memeriksa status Sibagi saat ini. Coba lagi beberapa detik lagi.");
      case "pending":
        return ctx.reply(
          `⏳ Pembayaran belum terdeteksi.\n` +
            `Sisa waktu QRIS: ~${outcome.remainingMinutes} menit.\n\n` +
            `Jika baru saja membayar, tunggu beberapa detik lalu tekan 🔄 Cek Status lagi (atau saldo akan masuk otomatis dalam ±1 menit).`
        );
    }
  } catch (error) {
    console.error("Sibagi status error:", error);
    await ctx.reply("⚠️ Belum bisa memeriksa status Sibagi saat ini.");
  }
});

bot.callbackQuery(/^sibagi_cancel_(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const paymentId = ctx.match[1];
  const { data: row, error } = await db.from("gtc_sibagi_payments")
    .select(SIBAGI_PAYMENT_SELECT)
    .eq("payment_id", paymentId).eq("telegram_id", ctx.from.id).maybeSingle();
  if (error) {
    console.error("Sibagi cancel lookup error:", error);
    return ctx.reply("⚠️ Database sedang bermasalah. Coba lagi nanti.");
  }
  if (!row) return ctx.reply("❌ Tagihan tidak ditemukan.");
  const invoice = row as SibagiPaymentRow;
  if (invoice.status === "credited") {
    return ctx.reply(`✅ Top up ${formatRp(Number(invoice.amount_idr))} sudah lunas dan masuk ke saldo, jadi tidak bisa dibatalkan.`);
  }
  if (invoice.status === "cancelled") {
    return ctx.reply("ℹ️ Top up ini sudah dibatalkan sebelumnya.");
  }
  if (invoice.status === "expired") {
    return ctx.reply("⌛ Top up ini sudah hangus. Silakan buat top up baru lewat menu 💳 Top Up.");
  }
  if (invoice.status !== "pending") {
    return ctx.reply("ℹ️ Pembayaran ini sedang diproses/diverifikasi sehingga tidak bisa dibatalkan.");
  }

  // Safety check: if the user already paid before pressing Cancel, credit instead of cancelling.
  try {
    const provider = await getSibagiPaymentStatus(paymentId, 6000);
    const providerStatus = String(provider?.status ?? "").toUpperCase();
    if (
      String(provider?.id ?? "") === paymentId &&
      Number(provider?.amount) === Number(invoice.total_amount) &&
      isPaidProviderStatus(providerStatus)
    ) {
      const outcome = await reconcileSibagiPayment(
        {
          db,
          getPaymentStatus: async () => provider,
          messenger: botTelegramMessenger,
          adminId,
          autoCreditMaxIdr: getSibagiAutoCreditMaxIdr()
        },
        invoice,
        "user_button"
      );
      if (outcome.outcome === "credited") {
        return ctx.reply(
          buildCreditReceiptMessage({
            amountIdr: outcome.amountIdr,
            totalAmount: outcome.totalAmount,
            paymentId,
            balanceIdr: outcome.balanceIdr
          }),
          { parse_mode: "HTML" }
        );
      }
      return ctx.reply("✅ Pembayaran untuk tagihan ini ternyata sudah masuk dan sedang diproses. Tidak dibatalkan.");
    }
  } catch {
    // Allow cancellation if status check is temporarily unreachable and user explicitly cancels.
  }

  const { data: cancelled, error: cancelError } = await db
    .from("gtc_sibagi_payments")
    .update({ status: "cancelled", last_polled_at: new Date().toISOString() })
    .eq("payment_id", paymentId)
    .eq("status", "pending")
    .select("payment_id");
  if (cancelError) {
    console.error("Sibagi cancel update error:", cancelError);
    return ctx.reply("⚠️ Gagal membatalkan top up. Coba lagi.");
  }
  if (!cancelled?.length) {
    return ctx.reply("ℹ️ Status tagihan sudah berubah. Tekan 🔄 Cek Status atau cek saldo Anda.");
  }
  await deleteQrMessageSafely(botTelegramMessenger, ctx.from.id, invoice.qr_message_id);
  return ctx.reply(
    `❌ Top up ${escapeHtml(formatRp(Number(invoice.amount_idr)))} (${htmlCode(paymentId)}) telah dibatalkan.\n` +
      `Jangan membayar menggunakan QRIS sebelumnya. Silakan buat top up baru lewat menu 💳 Top Up.`,
    { parse_mode: "HTML" }
  );
});

bot.command("sibagi_pending", async (ctx) => {
  if (adminId === null || ctx.from?.id !== adminId) return;
  const { data, error } = await db.from("gtc_sibagi_payments")
    .select("payment_id,telegram_id,amount_idr,total_amount")
    .eq("status", "review").order("created_at", { ascending: false }).limit(10);
  if (error) return ctx.reply("❌ Gagal mengambil transaksi review.");
  if (!data?.length) return ctx.reply("Tidak ada transaksi menunggu verifikasi.");
  for (const p of data) await notifyAdminForReview(String(p.payment_id), Number(p.telegram_id), Number(p.amount_idr), Number(p.total_amount));
});

bot.command("sibagi_log", async (ctx) => {
  if (!isBotAdmin(ctx.from?.id) || ctx.chat.type !== "private") {
    return ctx.reply("⛔ Perintah ini khusus admin di chat pribadi dengan bot.");
  }
  const arg = ctx.match.trim();
  let query = db
    .from("gtc_sibagi_payments")
    .select(SIBAGI_PAYMENT_SELECT)
    .order("created_at", { ascending: false })
    .limit(10);

  let filterLabel: string | undefined;
  if (arg) {
    if (/^\d{5,20}$/.test(arg)) {
      query = query.eq("telegram_id", Number(arg));
      filterLabel = `User ${arg}`;
    } else if (/^[a-zA-Z0-9_-]{1,128}$/.test(arg)) {
      query = query.eq("payment_id", arg);
      filterLabel = `ID ${arg}`;
    } else {
      return ctx.reply("Format: /sibagi_log, /sibagi_log ID_USER, atau /sibagi_log PAYMENT_ID");
    }
  }

  const { data, error } = await query;
  if (error) {
    console.error("Sibagi log lookup error:", error);
    return ctx.reply("❌ Gagal membaca log Sibagi. Pastikan migrasi SQL terbaru sudah dijalankan.");
  }
  return ctx.reply(formatSibagiLogMessage((data ?? []) as SibagiPaymentRow[], filterLabel), { parse_mode: "HTML" });
});

// Admin approval fallback for high-value, late, or failed auto-credit transactions.
bot.callbackQuery(/^sibagi_approve_(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (adminId === null || ctx.from.id !== adminId) return ctx.reply("⛔ Hanya admin yang dapat menyetujui pembayaran.");
  const paymentId = ctx.match[1];
  const { data: invoice, error: lookupError } = await db.from("gtc_sibagi_payments")
    .select("payment_id,telegram_id,amount_idr,total_amount,status,qr_message_id")
    .eq("payment_id", paymentId).maybeSingle();
  if (lookupError || !invoice) return ctx.reply("❌ Transaksi tidak ditemukan atau database bermasalah.");
  if (invoice.status === "credited") return ctx.reply("ℹ️ Transaksi ini sudah dikreditkan. Tidak ada saldo tambahan.");
  if (invoice.status !== "review") return ctx.reply(`⛔ Status ${invoice.status}; tidak dapat dikreditkan.`);
  // The admin explicitly attests to verifying the payment in Sibagi's dashboard.
  try {
    const { data, error } = await db.rpc("gtc_credit_sibagi_payment", {
      p_payment_id: paymentId, p_verified_amount: Number(invoice.total_amount)
    });
    if (error) throw error;
    if (data !== true) return ctx.reply("ℹ️ Tidak ada kredit baru (mungkin sudah diproses).");
    await db
      .from("gtc_sibagi_payments")
      .update({
        credit_source: "admin_manual",
        credited_at: new Date().toISOString(),
        review_reason: null,
        last_error: null
      })
      .eq("payment_id", paymentId);
    await grantReferralFirstTopupAndNotify(db, botTelegramMessenger, Number(invoice.telegram_id), Number(invoice.amount_idr));
    await deleteQrMessageSafely(botTelegramMessenger, Number(invoice.telegram_id), invoice.qr_message_id);
    const balanceIdr = await fetchWalletBalance(db, Number(invoice.telegram_id));
    await ctx.reply(`✅ Saldo ${formatRp(Number(invoice.amount_idr))} berhasil dikreditkan untuk ${invoice.telegram_id}.`);
    try {
      await bot.api.sendMessage(
        Number(invoice.telegram_id),
        buildCreditReceiptMessage({
          amountIdr: Number(invoice.amount_idr),
          totalAmount: Number(invoice.total_amount),
          paymentId,
          balanceIdr
        }),
        { parse_mode: "HTML" }
      );
    } catch (notifyError) { console.error("User notification failed:", notifyError); }
  } catch (error) {
    console.error("Sibagi credit approval error:", error);
    await ctx.reply("❌ Kredit saldo gagal. Periksa log Vercel sebelum mencoba lagi.");
  }
});

async function showTopupMenu(ctx: Context) {
  const isCashi = (process.env.PAYMENT_PROVIDER ?? "").trim().toLowerCase() === "cashi";
  const minText = isCashi ? "Minimal Rp2.000 (berlaku 20 menit)." : "Minimal Rp1.000.";
  const keyboard = new InlineKeyboard()
    .text("Rp5.000", "pay_5000")
    .text("Rp10.000", "pay_10000")
    .row()
    .text("Rp25.000", "pay_25000")
    .text("Rp50.000", "pay_50000");

  await ctx.reply(
    "💳 <b>TOP UP SALDO</b>\n\n" +
      "Pilih nominal di bawah.\n\n" +
      "Untuk nominal manual, ketuk untuk salin lalu ganti nominal:\n" +
      htmlCode("/topup 15000") +
      `\n\n${minText}`,
    {
      parse_mode: "HTML",
      reply_markup: keyboard
    }
  );
}

bot.callbackQuery("topup", async (ctx) => {
  await ctx.answerCallbackQuery();
  await showTopupMenu(ctx);
});

bot.callbackQuery(/^pay_(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();

  await processTopup(
    ctx,
    Number(ctx.match[1])
  );
});

bot.command("topup", async (ctx) => {
  const raw = ctx.match.trim();
  if (!raw) {
    return showTopupMenu(ctx);
  }
  const amount = Number(raw);

  await processTopup(ctx, amount);
});

// ==========================================
// 13. RIWAYAT TRANSAKSI
// ==========================================

async function handleHistory(ctx: Context) {
  if (!ctx.from) return;
  await register(ctx.from);

  const { data, error } = await db
    .from("gtc_wallet_transactions")
    .select(
      "kind,amount_idr,free_checks_delta,created_at,note"
    )
    .eq("telegram_id", ctx.from.id)
    .order("created_at", {
      ascending: false
    })
    .limit(10);

  if (error) {
    console.error("History error:", error);

    return ctx.reply(
      "❌ Gagal mengambil riwayat transaksi."
    );
  }

  if (!data || data.length === 0) {
    return ctx.reply(
      "📜 Belum ada riwayat transaksi."
    );
  }

  const lines = data.map((item) => {
    const date = new Date(
      item.created_at
    ).toLocaleDateString("id-ID");

    const quota = Number(
      item.free_checks_delta ?? 0
    );

    return (
      date +
      " | " +
      item.kind +
      " | " +
      formatRp(Number(item.amount_idr ?? 0)) +
      " | Kuota " +
      (quota > 0 ? "+" : "") +
      quota +
      (typeof item.note === "string" && item.note ? ` | ${item.note}` : "")
    );
  });

  await ctx.reply(
    "📜 RIWAYAT TRANSAKSI\n\n" +
      lines.join("\n")
  );
}

bot.callbackQuery("history", async (ctx) => {
  await ctx.answerCallbackQuery();
  await handleHistory(ctx);
});

bot.command("riwayat", async (ctx) => {
  await handleHistory(ctx);
});

bot.callbackQuery("contact_admin", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (adminId === null) return ctx.reply("⚠️ Admin belum dikonfigurasi. Silakan coba lagi nanti.");
  try {
    await register(ctx.from);
    const { data: ticketId, error } = await db.rpc("gtc_open_support_ticket", {
      p_telegram_id: ctx.from.id
    });
    if (error || typeof ticketId !== "string") throw error ?? new Error("Ticket creation failed");
    await ctx.reply(
      `💬 Silakan kirim pesan Anda. Pesan dan balasan berikutnya akan diteruskan melalui bot sampai tiket ditutup.\n` +
        `ID tiket: ${htmlCode(ticketId)}\n\n` +
        `Admin membalas lewat bot; akun Telegram admin tidak ditampilkan.`,
      { parse_mode: "HTML" }
    );
  } catch {
    await ctx.reply("❌ Belum bisa membuka tiket bantuan. Coba lagi nanti.");
  }
});

bot.callbackQuery(/^support_reply_([0-9a-f-]{36})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!isBotAdmin(ctx.from.id) || ctx.chat?.type !== "private") {
    return ctx.reply("⛔ Aksi ini khusus admin.");
  }
  return ctx.reply(`Balas lewat bot (ketuk untuk salin):\n${htmlCode(`/balas ${ctx.match[1]} `)}`, { parse_mode: "HTML" });
});

bot.callbackQuery(/^support_credit_([0-9a-f-]{36})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!isBotAdmin(ctx.from.id) || ctx.chat?.type !== "private") {
    return ctx.reply("⛔ Aksi ini khusus admin.");
  }
  return ctx.reply(
    `Untuk menyiapkan penambahan saldo dari tiket ini, ketuk untuk salin:\n${htmlCode(`/tambahsaldo ${ctx.match[1]} 10000 kompensasi`)}`,
    { parse_mode: "HTML" }
  );
});

bot.callbackQuery(/^support_close_([0-9a-f-]{36})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!isBotAdmin(ctx.from.id) || ctx.chat?.type !== "private") {
    return ctx.reply("⛔ Aksi ini khusus admin.");
  }
  const ticketId = ctx.match[1];
  const { data, error } = await db.rpc("gtc_close_support_ticket", {
    p_ticket_id: ticketId, p_actor_id: ctx.from.id, p_is_admin: true
  });
  if (error || data !== true) return ctx.reply("ℹ️ Tiket tidak ditemukan atau sudah ditutup.");
  const { data: ticket } = await db.from("gtc_support_tickets")
    .select("telegram_id").eq("id", ticketId).maybeSingle();
  if (ticket?.telegram_id) {
    try { await bot.api.sendMessage(Number(ticket.telegram_id), "✅ Tiket bantuan Anda sudah ditutup. Tekan Hubungi Admin dari menu jika perlu mengirim pesan lagi."); }
    catch { /* Closing the ticket is successful even if the user cannot be notified. */ }
  }
  return ctx.reply(`✅ Tiket ${ticketId} ditutup.`);
});

bot.command("balas", async (ctx) => {
  const adminUserId = ctx.from?.id;
  if (!isBotAdmin(adminUserId) || !adminUserId || ctx.chat.type !== "private") {
    return ctx.reply("⛔ Perintah ini khusus admin di chat pribadi dengan bot.");
  }
  const match = /^([0-9a-f-]{36})\s+([\s\S]+)$/i.exec(ctx.match.trim());
  if (!match) return ctx.reply("Format: /balas ID_TIKET pesan\nContoh: /balas 00000000-0000-0000-0000-000000000000 Halo, kami bantu ya.");
  const [, ticketId, replyText] = match;
  if (replyText.length > 4000) return ctx.reply("Balasan maksimal 4.000 karakter.");
  const { data: ticket, error } = await db.from("gtc_support_tickets")
    .select("telegram_id,status").eq("id", ticketId).maybeSingle();
  if (error || !ticket || ticket.status !== "open") return ctx.reply("❌ Tiket tidak ditemukan atau sudah ditutup.");
  try {
    await bot.api.sendMessage(Number(ticket.telegram_id), `💬 Balasan dari admin melalui bot:\n\n${replyText}`);
    await ctx.reply(`✅ Balasan untuk tiket ${ticketId} sudah dikirim melalui bot.`);
  } catch {
    await ctx.reply("❌ Bot tidak dapat mengirim pesan ke pengguna. Minta pengguna membuka bot kembali lalu coba lagi.");
  }
});

bot.command("tambahsaldo", async (ctx) => {
  const adminUserId = ctx.from?.id;
  if (!isBotAdmin(adminUserId) || !adminUserId || ctx.chat.type !== "private") {
    return ctx.reply("⛔ Perintah ini khusus admin di chat pribadi dengan bot.");
  }
  const match = /^([0-9a-f-]{36})\s+(\d+)(?:\s+([\s\S]+))?$/i.exec(ctx.match.trim());
  if (!match) return ctx.reply("Format: /tambahsaldo ID_TIKET nominal catatan\nContoh: /tambahsaldo 00000000-0000-0000-0000-000000000000 10000 kompensasi");
  const [, ticketId, amountText, note = ""] = match;
  const amount = Number(amountText);
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 1000000) {
    return ctx.reply("Nominal harus antara Rp1 dan Rp1.000.000.");
  }
  if (note.trim().length > 160) return ctx.reply("Catatan maksimal 160 karakter.");
  const { data: requestId, error } = await db.rpc("gtc_create_support_credit_request", {
    p_ticket_id: ticketId,
    p_amount_idr: amount,
    p_note: note.trim(),
    p_admin_telegram_id: adminUserId
  });
  if (error || typeof requestId !== "string") {
    console.error("Admin support credit request could not be created");
    return ctx.reply("❌ Gagal menyiapkan penambahan saldo. Pastikan tiket masih terbuka dan migrasi sudah dijalankan.");
  }
  return ctx.reply(
    `⚠️ KONFIRMASI TAMBAH SALDO\n\nTiket: ${ticketId}\nNominal: ${formatRp(amount)}\nCatatan: ${note.trim() || "—"}\n\nSaldo belum berubah. Lanjutkan?`,
    { reply_markup: new InlineKeyboard()
      .text("✅ Konfirmasi", `support_credit_confirm_${requestId}`)
      .text("✖️ Batal", `support_credit_cancel_${requestId}`) }
  );
});

bot.callbackQuery(/^support_credit_confirm_([0-9a-f-]{36})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!isBotAdmin(ctx.from.id) || ctx.chat?.type !== "private") {
    return ctx.reply("⛔ Aksi ini khusus admin.");
  }
  const { data, error } = await db.rpc("gtc_confirm_support_credit", {
    p_request_id: ctx.match[1], p_admin_telegram_id: ctx.from.id
  });
  if (error || !data || typeof data !== "object") {
    console.error("Admin support credit confirmation failed");
    return ctx.reply("❌ Saldo belum berubah. Periksa tiket dan status permintaan.");
  }
  const result = data as { status?: string; telegram_id?: number; amount?: number; balance?: number; ticket_id?: string; note?: string };
  if (result.status === "already_credited") {
    return ctx.reply("ℹ️ Kredit ini sudah pernah diproses. Tidak ada saldo tambahan.");
  }
  if (result.status !== "credited" || !result.telegram_id || !result.amount) {
    return ctx.reply("❌ Status kredit tidak dikenali. Periksa riwayat saldo.");
  }
  let userNotified = true;
  try {
    await bot.api.sendMessage(Number(result.telegram_id), `✅ Saldo Anda bertambah ${formatRp(Number(result.amount))}.${result.note ? `\nCatatan: ${result.note}` : ""}`);
  } catch { userNotified = false; }
  return ctx.reply(
    `✅ Saldo ${result.telegram_id} bertambah ${formatRp(Number(result.amount))}.\nSaldo sekarang: ${formatRp(Number(result.balance ?? 0))}.\nNotifikasi pengguna: ${userNotified ? "terkirim" : "gagal dikirim"}.`
  );
});

bot.callbackQuery(/^support_credit_cancel_([0-9a-f-]{36})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!isBotAdmin(ctx.from.id) || ctx.chat?.type !== "private") {
    return ctx.reply("⛔ Aksi ini khusus admin.");
  }
  const { data, error } = await db.rpc("gtc_cancel_support_credit_request", {
    p_request_id: ctx.match[1], p_admin_telegram_id: ctx.from.id
  });
  if (error) return ctx.reply("❌ Permintaan tidak dapat dibatalkan.");
  return ctx.reply(data === true ? "✅ Penambahan saldo dibatalkan. Saldo tidak berubah." : "ℹ️ Permintaan sudah diproses atau tidak aktif.");
});

bot.on("message", async (ctx, next) => {
  const userId = ctx.from?.id;
  if (!userId || ctx.chat.type !== "private") return next();

  // 1. Jika pengguna sedang memiliki tiket bantuan terbuka, teruskan pesan ke admin.
  if (userId !== adminId && adminId !== null) {
    let ticketId: string | null = null;
    try {
      const { data, error } = await db.rpc("gtc_claim_support_message", { p_telegram_id: userId });
      if (error) throw error;
      ticketId = typeof data === "string" ? data : null;
    } catch {
      ticketId = null;
    }
    if (ticketId) {
      try {
        await bot.api.sendMessage(
          adminId,
          `📩 <b>PESAN TIKET BANTUAN</b>\n` +
            `Tiket: ${htmlCode(ticketId)}\n` +
            `Telegram ID pengguna: ${htmlCode(userId)}\n\n` +
            `Balas: ${htmlCode(`/balas ${ticketId} `)}\n` +
            `Tambah saldo: ${htmlCode(`/tambahsaldo ${ticketId} 10000 catatan`)}`,
          {
            parse_mode: "HTML",
            reply_markup: new InlineKeyboard()
              .text("✉️ Balas", `support_reply_${ticketId}`)
              .text("➕ Tambah saldo", `support_credit_${ticketId}`)
              .row()
              .text("🔒 Tutup tiket", `support_close_${ticketId}`)
          }
        );
        await ctx.api.copyMessage(adminId, ctx.chat.id, ctx.message.message_id);
        await ctx.reply("✅ Pesan Anda sudah diteruskan ke admin. Balasan akan dikirimkan melalui bot.");
      } catch {
        await ctx.reply("⚠️ Pesan belum berhasil diteruskan. Tekan Hubungi Admin lalu kirim ulang.");
      }
      return;
    }
  }

  // 2. Shortcut UX: jika pengguna langsung mengirim nomor HP (tanpa /cek), tawarkan pilihan Instan vs Standar.
  const text = "text" in ctx.message && typeof ctx.message.text === "string" ? ctx.message.text : "";
  const quickPhone = tryParseQuickPhone(text);
  if (!quickPhone) return next();

  const canInstant = automationEnabled(process.env.CHECK_AUTOMATION_MODE, userId, adminId);
  const keyboard = new InlineKeyboard();
  if (canInstant) {
    keyboard.text(`⚡ Cek Instan (${formatRp(INSTANT_CHECK_PRICE)})`, `quick_check:instant:${quickPhone}`).row();
  }
  keyboard.text(`🔎 Cek Standar (${formatRp(STANDARD_CHECK_PRICE)})`, `quick_check:standard:${quickPhone}`);

  await ctx.reply(
    `🔎 <b>NOMOR TERDETEKSI</b>\n` +
      `📱 Nomor: ${htmlCode(quickPhone)}\n\n` +
      `Pilih mode pengecekan:\n` +
      (canInstant ? `• ⚡ <b>Instan</b> — ${escapeHtml(formatRp(INSTANT_CHECK_PRICE))} (±2–5 detik)\n` : "") +
      `• 🔎 <b>Standar</b> — ${escapeHtml(formatRp(STANDARD_CHECK_PRICE))} (±10–60 detik)\n\n` +
      `<i>Biaya dipotong setelah hasil selesai (kuota gratis dipakai lebih dahulu).</i>`,
    {
      parse_mode: "HTML",
      reply_markup: keyboard
    }
  );
});

// ==========================================
// 14. MENU BANTUAN
// ==========================================

async function handleHelp(ctx: Context) {
  const showInstant = ctx.chat?.type === "private" && !!ctx.from && automationEnabled(
    process.env.CHECK_AUTOMATION_MODE, ctx.from.id, adminId
  );

  await ctx.reply(
    "❓ <b>BANTUAN GETCONTACT BOT</b>\n\n" +
      "💡 <b>Cara tercepat cek nomor:</b> langsung kirim nomor HP (misal " + htmlCode("081234567890") + ") di chat ini, lalu pilih Standar atau Instan!\n\n" +
      "🏠 /start — Buka bot\n" +
      "📋 /menu — Tampilkan menu\n" +
      "🔎 /cek — Cek nomor standar\n" +
      "⚡ /cek_instan — Cek nomor instan\n" +
      "🎁 /trial — Klaim 1x gratis\n" +
      "👥 /referral — Undang pengguna baru\n" +
      "💰 /saldo — Cek saldo dan kuota\n" +
      "💳 /topup — Isi saldo via QRIS otomatis\n" +
      "📜 /riwayat — Lihat transaksi\n\n" +
      "💵 Harga cek standar: " +
      escapeHtml(formatRp(STANDARD_CHECK_PRICE)) +
      "\n⚡ Harga cek instan: " +
      escapeHtml(formatRp(INSTANT_CHECK_PRICE)) +
      "\n\n" +
      "Ketuk untuk salin contoh perintah:\n" +
      "🔎 Cek standar: " + htmlCode("/cek 08xxxxxxxxxx") +
      (showInstant ? "\n⚡ Cek instan: " + htmlCode("/cek_instan 08xxxxxxxxxx") : "") +
      "\n💳 Top up manual: " + htmlCode("/topup 15000") +
      "\n\nBonus referral diberikan otomatis setelah undangan melakukan top up pertamanya (minimal Rp1.000).",
    {
      parse_mode: "HTML",
      reply_markup: new InlineKeyboard().text("💬 Hubungi Admin", "contact_admin")
    }
  );
}

bot.callbackQuery("help", async (ctx) => {
  await ctx.answerCallbackQuery();
  await handleHelp(ctx);
});

bot.command("bantuan", async (ctx) => {
  await handleHelp(ctx);
});

// ==========================================
// 15. ERROR HANDLER
// ==========================================

bot.catch((error) => {
  console.error(
    "GetContact Bot Error:",
    error.error
  );
});
