import type { SupabaseClient } from "@supabase/supabase-js";
import { escapeHtml, htmlCode } from "./bot-menu.js";

export const SIBAGI_QR_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_SIBAGI_AUTO_CREDIT_MAX_IDR = 50_000;
export const SIBAGI_USER_CHECK_COOLDOWN_MS = 4_000;
export const SIBAGI_LATE_LOOKBACK_MS = 2 * 60 * 60 * 1000;
export const SIBAGI_LATE_RECHECK_INTERVAL_MS = 5 * 60 * 1000;

const PAID_STATUSES = new Set(["SUCCESS", "PAID", "SETTLED", "COMPLETED"]);

export type SibagiCreditSource = "user_button" | "cron";

export type SibagiPaymentRow = {
  payment_id: string;
  telegram_id: number;
  amount_idr: number;
  total_amount: number;
  status: string;
  created_at?: string | null;
  expires_at?: string | null;
  bot_expires_at?: string | null;
  qr_message_id?: number | null;
  poll_count?: number | null;
  last_polled_at?: string | null;
  last_provider_status?: string | null;
  last_error?: string | null;
  credit_source?: string | null;
  credited_at?: string | null;
  review_reason?: string | null;
  late_payment_alerted_at?: string | null;
};

export type SibagiProviderStatusResponse = {
  id?: unknown;
  amount?: unknown;
  status?: unknown;
};

export type TelegramMessenger = {
  sendMessage: (chatId: number, text: string, replyMarkup?: unknown, parseMode?: "HTML") => Promise<void>;
  deleteMessage?: (chatId: number, messageId: number) => Promise<void>;
};

export type SibagiReconcileDeps = {
  db: Pick<SupabaseClient, "from" | "rpc">;
  getPaymentStatus: (paymentId: string) => Promise<SibagiProviderStatusResponse>;
  messenger: TelegramMessenger;
  adminId: number | null;
  autoCreditMaxIdr: number;
  now?: () => number;
};

export type SibagiReconcileResult =
  | { outcome: "credited"; amountIdr: number; totalAmount: number; balanceIdr: number | null }
  | { outcome: "already_credited"; amountIdr: number }
  | { outcome: "review"; reason: "amount_over_limit" | "credit_failed" | "in_progress" | "existing_review" }
  | { outcome: "expired"; reason: "provider_expired" | "timeout_15m" }
  | { outcome: "pending"; remainingMinutes: number; providerStatus: string }
  | { outcome: "mismatch"; providerStatus: string }
  | { outcome: "cancelled" }
  | { outcome: "provider_error"; error: string };

export const SIBAGI_PAYMENT_SELECT =
  "payment_id,telegram_id,amount_idr,total_amount,status,created_at,expires_at,bot_expires_at,qr_message_id,poll_count,last_polled_at,last_provider_status,last_error,credit_source,credited_at,review_reason,late_payment_alerted_at";

export function formatRp(amount: number): string {
  return "Rp" + Number(amount).toLocaleString("id-ID");
}

export function getSibagiAutoCreditMaxIdr(raw = process.env.SIBAGI_AUTO_CREDIT_MAX_IDR): number {
  if (!raw || !/^\d+$/.test(raw.trim())) return DEFAULT_SIBAGI_AUTO_CREDIT_MAX_IDR;
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1000 || parsed > 1_000_000) {
    return DEFAULT_SIBAGI_AUTO_CREDIT_MAX_IDR;
  }
  return parsed;
}

export function computeBotExpiresAt(createdAtMs: number, providerExpiresAt?: string | null): Date {
  const defaultLimitMs = createdAtMs + SIBAGI_QR_TTL_MS;
  if (typeof providerExpiresAt === "string" && providerExpiresAt.trim()) {
    const providerMs = Date.parse(providerExpiresAt);
    if (Number.isFinite(providerMs) && providerMs > createdAtMs) {
      return new Date(Math.min(defaultLimitMs, providerMs));
    }
  }
  return new Date(defaultLimitMs);
}

export function getEffectiveExpiryMs(
  row: Pick<SibagiPaymentRow, "bot_expires_at" | "expires_at" | "created_at">
): number {
  if (typeof row.bot_expires_at === "string") {
    const ms = Date.parse(row.bot_expires_at);
    if (Number.isFinite(ms)) return ms;
  }
  const createdMs = typeof row.created_at === "string" ? Date.parse(row.created_at) : Number.NaN;
  const fallbackMs = Number.isFinite(createdMs) ? createdMs + SIBAGI_QR_TTL_MS : Number.NaN;
  const providerMs = typeof row.expires_at === "string" ? Date.parse(row.expires_at) : Number.NaN;
  if (Number.isFinite(fallbackMs) && Number.isFinite(providerMs)) {
    return Math.min(fallbackMs, providerMs);
  }
  if (Number.isFinite(fallbackMs)) return fallbackMs;
  if (Number.isFinite(providerMs)) return providerMs;
  return Number.NaN;
}

export function getRemainingMinutes(expiryMs: number, nowMs = Date.now()): number {
  if (!Number.isFinite(expiryMs)) return 0;
  const diffMs = expiryMs - nowMs;
  if (diffMs <= 0) return 0;
  return Math.max(1, Math.ceil(diffMs / 60_000));
}

export function formatWibTime(input: Date | string): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return "-";
  const text = new Intl.DateTimeFormat("id-ID", {
    timeZone: "Asia/Jakarta",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).format(date);
  return `${text.replace(".", ":")} WIB`;
}

export function formatWibDateTime(input: Date | string | null | undefined): string {
  if (!input) return "-";
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return "-";
  const text = new Intl.DateTimeFormat("id-ID", {
    timeZone: "Asia/Jakarta",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).format(date);
  return `${text.replace(".", ":")} WIB`;
}

export function sanitizeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "Unknown error";
  return raw.replace(/[\r\n\t]+/g, " ").trim().slice(0, 160) || "Unknown error";
}

export function isPaidProviderStatus(status: string): boolean {
  return PAID_STATUSES.has(status.toUpperCase());
}

export function buildSibagiQrCaption(params: {
  amountIdr: number;
  totalAmount: number;
  paymentId: string;
  botExpiresAt: Date;
}): string {
  return (
    `💳 <b>PEMBAYARAN QRIS (BERLAKU 15 MENIT)</b>\n\n` +
    `💵 Nominal saldo: ${escapeHtml(formatRp(params.amountIdr))}\n` +
    `💰 Total bayar: ${escapeHtml(formatRp(params.totalAmount))}\n` +
    `🆔 ID: ${htmlCode(params.paymentId)}\n\n` +
    `💡 Pakai 1 HP? Simpan gambar QRIS ini, lalu unggah dari galeri di aplikasi DANA/GoPay/OVO/m-banking.\n` +
    `⏳ Berlaku 15 menit (sampai ${escapeHtml(formatWibTime(params.botExpiresAt))}). Jika melewati batas waktu, QRIS otomatis hangus.\n\n` +
    `Setelah membayar, tekan 🔄 Cek Status agar saldo langsung masuk (atau tunggu ±1 menit masuk otomatis).`
  );
}

export function buildCreditReceiptMessage(params: {
  amountIdr: number;
  totalAmount: number;
  paymentId: string;
  balanceIdr: number | null;
}): string {
  const balanceLine = params.balanceIdr !== null ? `\n🏦 Saldo sekarang: ${escapeHtml(formatRp(params.balanceIdr))}` : "";
  return (
    `✅ <b>TOP UP BERHASIL!</b>\n\n` +
    `💵 Nominal masuk: ${escapeHtml(formatRp(params.amountIdr))}\n` +
    `💰 Total dibayar: ${escapeHtml(formatRp(params.totalAmount))}\n` +
    `🆔 ID: ${htmlCode(params.paymentId)}` +
    `${balanceLine}\n\n` +
    `Saldo sudah otomatis ditambahkan ke akunmu.`
  );
}

export function buildExpiredMessage(paymentId: string): string {
  return (
    `⌛ Waktu top up 15 menit sudah habis.\n` +
    `🆔 ID: ${htmlCode(paymentId)}\n\n` +
    `QRIS ini sudah hangus. Silakan buat top up baru lewat menu 💳 Top Up.`
  );
}

export function createTelegramRestMessenger(botToken: string): TelegramMessenger {
  return {
    async sendMessage(chatId: number, text: string, replyMarkup?: unknown, parseMode?: "HTML") {
      const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          ...(parseMode ? { parse_mode: parseMode } : {}),
          ...(replyMarkup ? { reply_markup: replyMarkup } : {})
        }),
        signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) throw new Error(`Telegram sendMessage HTTP ${response.status}`);
    },
    async deleteMessage(chatId: number, messageId: number) {
      const response = await fetch(`https://api.telegram.org/bot${botToken}/deleteMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
        signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) throw new Error(`Telegram deleteMessage HTTP ${response.status}`);
    }
  };
}

export async function deleteQrMessageSafely(
  messenger: TelegramMessenger,
  chatId: number,
  qrMessageId: number | null | undefined
): Promise<void> {
  const messageId = Number(qrMessageId);
  if (!messenger.deleteMessage || !Number.isSafeInteger(messageId) || messageId <= 0) return;
  try {
    await messenger.deleteMessage(chatId, messageId);
  } catch {
    // Message may already be deleted or older than Telegram's 48h limit.
  }
}

export async function fetchWalletBalance(
  db: Pick<SupabaseClient, "from">,
  telegramId: number
): Promise<number | null> {
  try {
    const { data, error } = await db
      .from("gtc_wallets")
      .select("balance_idr")
      .eq("telegram_id", telegramId)
      .maybeSingle();
    if (error || !data) return null;
    const balance = Number(data.balance_idr);
    return Number.isSafeInteger(balance) ? balance : null;
  } catch {
    return null;
  }
}

/** Award 1 free check to the inviter when the referred user completes their
 * first paid top-up (>= Rp1.000). Best-effort so it never fails a credited top-up. */
export async function grantReferralFirstTopupAndNotify(
  db: Pick<SupabaseClient, "rpc">,
  messenger: TelegramMessenger,
  telegramId: number,
  amountIdr: number
): Promise<boolean> {
  try {
    const { data, error } = await db.rpc("gtc_grant_referral_first_topup", {
      p_telegram_id: telegramId,
      p_amount_idr: amountIdr
    });
    if (error || !data || typeof data !== "object") {
      if (error) console.error("Referral first-topup RPC failed:", sanitizeErrorMessage(error));
      return false;
    }
    const outcome = data as { rewarded?: unknown; referrer_telegram_id?: unknown };
    if (outcome.rewarded !== true) return false;
    const referrerId = Number(outcome.referrer_telegram_id);
    if (Number.isSafeInteger(referrerId) && referrerId > 0) {
      await sendUserSafely(
        messenger,
        referrerId,
        `🎁 <b>Bonus referral masuk!</b>\nPengguna baru yang kamu undang telah melakukan top up pertamanya. Kamu mendapat <b>1 kuota cek gratis</b>.`,
        "HTML"
      );
    }
    return true;
  } catch (error) {
    console.error("Referral first-topup reward error:", sanitizeErrorMessage(error));
    return false;
  }
}

async function sendAdminSafely(
  messenger: TelegramMessenger,
  adminId: number | null,
  text: string,
  replyMarkup?: unknown,
  parseMode?: "HTML"
): Promise<void> {
  if (adminId === null) return;
  try {
    await messenger.sendMessage(adminId, text, replyMarkup, parseMode);
  } catch (error) {
    console.error("Admin Telegram notification failed:", sanitizeErrorMessage(error));
  }
}

async function sendUserSafely(
  messenger: TelegramMessenger,
  telegramId: number,
  text: string,
  parseMode?: "HTML"
): Promise<void> {
  try {
    await messenger.sendMessage(telegramId, text, undefined, parseMode);
  } catch (error) {
    console.error("User Telegram notification failed:", sanitizeErrorMessage(error));
  }
}

function sourceLabel(source: SibagiCreditSource): string {
  return source === "user_button" ? "tombol user" : "cron otomatis";
}

function adminApproveKeyboard(paymentId: string) {
  return {
    inline_keyboard: [[{ text: "✅ Sudah diverifikasi — kredit saldo", callback_data: `sibagi_approve_${paymentId}` }]]
  };
}

/** Reconcile a single pending Sibagi invoice against Sibagi status.
 * Uses an atomic pending -> review claim before invoking gtc_credit_sibagi_payment
 * so concurrent user button clicks and cron ticks never double-credit. */
export async function reconcileSibagiPayment(
  deps: SibagiReconcileDeps,
  invoice: SibagiPaymentRow,
  source: SibagiCreditSource
): Promise<SibagiReconcileResult> {
  const nowMs = deps.now ? deps.now() : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nextPollCount = Number(invoice.poll_count ?? 0) + 1;
  const expiryMs = getEffectiveExpiryMs(invoice);
  const isTimedOut = Number.isFinite(expiryMs) && nowMs >= expiryMs;
  const userId = Number(invoice.telegram_id);
  const amountIdr = Number(invoice.amount_idr);
  const totalAmount = Number(invoice.total_amount);

  let result: SibagiProviderStatusResponse;
  try {
    result = await deps.getPaymentStatus(invoice.payment_id);
  } catch (error) {
    const errText = sanitizeErrorMessage(error);
    await deps.db
      .from("gtc_sibagi_payments")
      .update({
        poll_count: nextPollCount,
        last_polled_at: nowIso,
        last_error: errText
      })
      .eq("payment_id", invoice.payment_id)
      .eq("status", "pending");
    return { outcome: "provider_error", error: errText };
  }

  const reportedId = String(result?.id ?? "");
  const reportedTotal = Number(result?.amount);
  const providerStatus = String(result?.status ?? "UNKNOWN").toUpperCase();

  if (
    reportedId !== invoice.payment_id ||
    !Number.isSafeInteger(reportedTotal) ||
    reportedTotal !== totalAmount
  ) {
    await deps.db
      .from("gtc_sibagi_payments")
      .update({
        poll_count: nextPollCount,
        last_polled_at: nowIso,
        last_provider_status: providerStatus,
        last_error: "status_mismatch"
      })
      .eq("payment_id", invoice.payment_id)
      .eq("status", "pending");
    return { outcome: "mismatch", providerStatus };
  }

  if (isPaidProviderStatus(providerStatus)) {
    const autoEligible = amountIdr <= deps.autoCreditMaxIdr;
    const reviewReason = autoEligible ? "auto_credit_in_progress" : "amount_over_limit";

    const { data: claimed, error: claimError } = await deps.db
      .from("gtc_sibagi_payments")
      .update({
        status: "review",
        review_reason: reviewReason,
        poll_count: nextPollCount,
        last_polled_at: nowIso,
        last_provider_status: providerStatus,
        last_error: null
      })
      .eq("payment_id", invoice.payment_id)
      .eq("status", "pending")
      .select("payment_id");
    if (claimError) throw claimError;

    if (!claimed?.length) {
      const { data: latest } = await deps.db
        .from("gtc_sibagi_payments")
        .select("status,review_reason")
        .eq("payment_id", invoice.payment_id)
        .maybeSingle();
      const currentStatus = String(latest?.status ?? "");
      if (currentStatus === "credited") return { outcome: "already_credited", amountIdr };
      if (currentStatus === "expired") return { outcome: "expired", reason: "timeout_15m" };
      if (currentStatus === "cancelled") return { outcome: "cancelled" };
      return {
        outcome: "review",
        reason: latest?.review_reason === "auto_credit_in_progress" ? "in_progress" : "existing_review"
      };
    }

    await deleteQrMessageSafely(deps.messenger, userId, invoice.qr_message_id);

    if (!autoEligible) {
      await sendAdminSafely(
        deps.messenger,
        deps.adminId,
        `🔔 <b>VERIFIKASI TOP UP SIBAGI (NOMINAL DI ATAS BATAS OTOMATIS)</b>\n\n` +
          `Pengguna: ${htmlCode(userId)}\n` +
          `Saldo: ${escapeHtml(formatRp(amountIdr))}\n` +
          `Total dibayar: ${escapeHtml(formatRp(totalAmount))}\n` +
          `Batas otomatis: ${escapeHtml(formatRp(deps.autoCreditMaxIdr))}\n` +
          `Payment ID: ${htmlCode(invoice.payment_id)}\n\n` +
          `Pastikan transaksi yang SAMA benar-benar diterima di dashboard Sibagi sebelum menyetujui.`,
        adminApproveKeyboard(invoice.payment_id),
        "HTML"
      );
      if (source === "cron") {
        await sendUserSafely(
          deps.messenger,
          userId,
          `✅ Pembayaran ${escapeHtml(formatRp(amountIdr))} sudah terdeteksi.\n` +
            `Karena nominal di atas batas otomatis (${escapeHtml(formatRp(deps.autoCreditMaxIdr))}), transaksi menunggu verifikasi cepat admin. Tidak perlu membayar ulang.`,
          "HTML"
        );
      }
      return { outcome: "review", reason: "amount_over_limit" };
    }

    try {
      const { data: credited, error: creditError } = await deps.db.rpc("gtc_credit_sibagi_payment", {
        p_payment_id: invoice.payment_id,
        p_verified_amount: totalAmount
      });
      if (creditError) throw creditError;
      if (credited !== true) {
        return { outcome: "already_credited", amountIdr };
      }
    } catch (error) {
      const errText = sanitizeErrorMessage(error);
      await deps.db
        .from("gtc_sibagi_payments")
        .update({
          review_reason: "credit_failed",
          last_error: errText
        })
        .eq("payment_id", invoice.payment_id)
        .eq("status", "review");

      await sendAdminSafely(
        deps.messenger,
        deps.adminId,
        `⚠️ <b>AUTO-CREDIT SIBAGI GAGAL — PERLU KONFIRMASI MANUAL</b>\n\n` +
          `Pengguna: ${htmlCode(userId)}\n` +
          `Saldo: ${escapeHtml(formatRp(amountIdr))}\n` +
          `Total dibayar: ${escapeHtml(formatRp(totalAmount))}\n` +
          `Payment ID: ${htmlCode(invoice.payment_id)}\n` +
          `Error: ${escapeHtml(errText)}\n\n` +
          `Periksa saldo/dashboard Sibagi lalu tekan tombol jika belum terkredit.`,
        adminApproveKeyboard(invoice.payment_id),
        "HTML"
      );
      if (source === "cron") {
        await sendUserSafely(
          deps.messenger,
          userId,
          `✅ Pembayaran ${escapeHtml(formatRp(amountIdr))} sudah terdeteksi, tetapi proses kredit otomatis mengalami kendala sementara.\n` +
            `Admin sudah diberi tahu untuk segera memproses saldo Anda. Jangan membayar ulang.`,
          "HTML"
        );
      }
      return { outcome: "review", reason: "credit_failed" };
    }

    await deps.db
      .from("gtc_sibagi_payments")
      .update({
        credit_source: source,
        credited_at: nowIso,
        review_reason: null,
        last_error: null
      })
      .eq("payment_id", invoice.payment_id);

    await grantReferralFirstTopupAndNotify(deps.db, deps.messenger, userId, amountIdr);

    const balanceIdr = await fetchWalletBalance(deps.db, userId);

    if (source === "cron") {
      await sendUserSafely(
        deps.messenger,
        userId,
        buildCreditReceiptMessage({
          amountIdr,
          totalAmount,
          paymentId: invoice.payment_id,
          balanceIdr
        }),
        "HTML"
      );
    }

    await sendAdminSafely(
      deps.messenger,
      deps.adminId,
      `✅ <b>TOP UP OTOMATIS BERHASIL (SIBAGI)</b>\n\n` +
        `Pengguna: ${htmlCode(userId)}\n` +
        `Saldo masuk: ${escapeHtml(formatRp(amountIdr))}\n` +
        `Total bayar: ${escapeHtml(formatRp(totalAmount))}\n` +
        `ID: ${htmlCode(invoice.payment_id)}\n` +
        `Sumber: ${escapeHtml(sourceLabel(source))}`,
      undefined,
      "HTML"
    );

    return { outcome: "credited", amountIdr, totalAmount, balanceIdr };
  }

  if (providerStatus === "EXPIRED" || isTimedOut) {
    const reason = providerStatus === "EXPIRED" ? "provider_expired" : "timeout_15m";
    const { data: expiredRows, error: expireError } = await deps.db
      .from("gtc_sibagi_payments")
      .update({
        status: "expired",
        poll_count: nextPollCount,
        last_polled_at: nowIso,
        last_provider_status: providerStatus,
        last_error: null
      })
      .eq("payment_id", invoice.payment_id)
      .eq("status", "pending")
      .select("payment_id");
    if (expireError) throw expireError;

    if (expiredRows?.length) {
      await deleteQrMessageSafely(deps.messenger, userId, invoice.qr_message_id);
      if (source === "cron") {
        await sendUserSafely(deps.messenger, userId, buildExpiredMessage(invoice.payment_id), "HTML");
      }
    }
    return { outcome: "expired", reason };
  }

  await deps.db
    .from("gtc_sibagi_payments")
    .update({
      poll_count: nextPollCount,
      last_polled_at: nowIso,
      last_provider_status: providerStatus,
      last_error: null
    })
    .eq("payment_id", invoice.payment_id)
    .eq("status", "pending");

  return {
    outcome: "pending",
    remainingMinutes: getRemainingMinutes(expiryMs, nowMs),
    providerStatus
  };
}

/** Safety check for invoices already marked expired by the 15-minute bot cutoff,
 * in case a user paid from a saved screenshot before Sibagi's own QRIS expired. */
export async function checkLatePaidExpiredInvoice(
  deps: Omit<SibagiReconcileDeps, "autoCreditMaxIdr">,
  invoice: SibagiPaymentRow
): Promise<"late_paid_alerted" | "confirmed_expired" | "still_unpaid" | "provider_error"> {
  const nowMs = deps.now ? deps.now() : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nextPollCount = Number(invoice.poll_count ?? 0) + 1;
  const userId = Number(invoice.telegram_id);
  const amountIdr = Number(invoice.amount_idr);
  const totalAmount = Number(invoice.total_amount);

  let result: SibagiProviderStatusResponse;
  try {
    result = await deps.getPaymentStatus(invoice.payment_id);
  } catch (error) {
    await deps.db
      .from("gtc_sibagi_payments")
      .update({
        poll_count: nextPollCount,
        last_polled_at: nowIso,
        last_error: sanitizeErrorMessage(error)
      })
      .eq("payment_id", invoice.payment_id)
      .eq("status", "expired");
    return "provider_error";
  }

  const reportedId = String(result?.id ?? "");
  const reportedTotal = Number(result?.amount);
  const providerStatus = String(result?.status ?? "UNKNOWN").toUpperCase();
  if (reportedId !== invoice.payment_id || !Number.isSafeInteger(reportedTotal) || reportedTotal !== totalAmount) {
    return "provider_error";
  }

  if (isPaidProviderStatus(providerStatus)) {
    const { data: moved, error } = await deps.db
      .from("gtc_sibagi_payments")
      .update({
        status: "review",
        review_reason: "late_payment",
        late_payment_alerted_at: nowIso,
        poll_count: nextPollCount,
        last_polled_at: nowIso,
        last_provider_status: providerStatus,
        last_error: null
      })
      .eq("payment_id", invoice.payment_id)
      .eq("status", "expired")
      .select("payment_id");
    if (error) throw error;

    if (moved?.length) {
      await sendAdminSafely(
        deps.messenger,
        deps.adminId,
        `⚠️ <b>PEMBAYARAN TELAT TERDETEKSI (SETELAH 15 MENIT)</b>\n\n` +
          `Pengguna: ${htmlCode(userId)}\n` +
          `Saldo: ${escapeHtml(formatRp(amountIdr))}\n` +
          `Total dibayar: ${escapeHtml(formatRp(totalAmount))}\n` +
          `Payment ID: ${htmlCode(invoice.payment_id)}\n\n` +
          `QRIS ini sudah dinyatakan hangus, tetapi Sibagi melaporkan pembayaran berhasil. Verifikasi di dashboard Sibagi sebelum mengkreditkan saldo.`,
        adminApproveKeyboard(invoice.payment_id),
        "HTML"
      );
    }
    return "late_paid_alerted";
  }

  const providerExpiryMs = typeof invoice.expires_at === "string" ? Date.parse(invoice.expires_at) : Number.NaN;
  const createdMs = typeof invoice.created_at === "string" ? Date.parse(invoice.created_at) : Number.NaN;
  const doneChecking =
    providerStatus === "EXPIRED" ||
    (Number.isFinite(providerExpiryMs) && nowMs > providerExpiryMs + 10 * 60_000) ||
    (Number.isFinite(createdMs) && nowMs > createdMs + SIBAGI_LATE_LOOKBACK_MS);

  await deps.db
    .from("gtc_sibagi_payments")
    .update({
      poll_count: nextPollCount,
      last_polled_at: nowIso,
      last_provider_status: providerStatus,
      ...(doneChecking ? { late_payment_alerted_at: nowIso } : {})
    })
    .eq("payment_id", invoice.payment_id)
    .eq("status", "expired");

  return doneChecking ? "confirmed_expired" : "still_unpaid";
}

function statusBadge(status: string): string {
  switch (status) {
    case "credited": return "✅ credited";
    case "pending": return "⏳ pending";
    case "review": return "🔎 review";
    case "expired": return "⌛ expired";
    case "cancelled": return "❌ cancelled";
    default: return status;
  }
}

function creditSourceText(source: string | null | undefined): string {
  switch (source) {
    case "user_button": return "tombol user";
    case "cron": return "cron";
    case "admin_manual": return "admin";
    default: return "-";
  }
}

export function formatSibagiLogMessage(rows: SibagiPaymentRow[], filterLabel?: string): string {
  const title = filterLabel
    ? `📜 <b>LOG TOP UP SIBAGI (${escapeHtml(filterLabel)})</b>`
    : "📜 <b>LOG TOP UP SIBAGI (10 TERBARU)</b>";
  if (!rows.length) {
    return `${title}\n\nBelum ada data transaksi yang cocok.`;
  }

  const footer = `\n\nFilter: ${htmlCode("/sibagi_log ID_USER")} atau ${htmlCode("/sibagi_log PAYMENT_ID")}`;
  const entries: string[] = [];
  let totalLength = title.length + footer.length + 2;

  for (let idx = 0; idx < rows.length; idx += 1) {
    const row = rows[idx];
    const parts = [
      `${idx + 1}. ${escapeHtml(statusBadge(row.status))} | ${escapeHtml(formatRp(Number(row.amount_idr)))} (bayar ${escapeHtml(formatRp(Number(row.total_amount)))})`,
      `   User: ${htmlCode(row.telegram_id)} | ID: ${htmlCode(row.payment_id)}`,
      `   Buat: ${escapeHtml(formatWibDateTime(row.created_at))} | Poll: ${Number(row.poll_count ?? 0)}x | Sibagi: ${escapeHtml(row.last_provider_status ?? "-")}`,
      `   Cek terakhir: ${escapeHtml(formatWibDateTime(row.last_polled_at))} | Sumber: ${escapeHtml(creditSourceText(row.credit_source))}`
    ];
    if (row.review_reason) parts.push(`   Alasan review: ${escapeHtml(row.review_reason)}`);
    if (row.last_error) parts.push(`   Error: ${escapeHtml(row.last_error)}`);
    const entry = parts.join("\n");
    if (totalLength + entry.length + 2 > 3950) break;
    entries.push(entry);
    totalLength += entry.length + 2;
  }

  return `${title}\n\n${entries.join("\n\n")}${footer}`;
}
