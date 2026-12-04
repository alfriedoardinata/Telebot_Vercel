import type { SupabaseClient } from "@supabase/supabase-js";
import { escapeHtml, htmlCode } from "./bot-menu.js";
import type { CashiStatusResult } from "./cashi.js";
import {
  deleteQrMessageSafely,
  formatRp,
  formatWibDateTime,
  formatWibTime,
  getRemainingMinutes,
  grantReferralFirstTopupAndNotify,
  sanitizeErrorMessage,
  type TelegramMessenger
} from "./sibagi-payment.js";

export const CASHI_USER_CHECK_COOLDOWN_MS = 4_000;

export const CASHI_PAYMENT_SELECT =
  "order_id,payment_id,telegram_id,amount_idr,request_amount,total_amount,fee_idr,status,qr_message_id,expires_at,poll_count,last_polled_at,last_provider_status,last_error,credit_source,credited_at,created_at";

export type CashiPaymentRow = {
  order_id: string;
  payment_id?: string | null;
  telegram_id: number;
  amount_idr: number;
  request_amount: number;
  total_amount: number;
  fee_idr?: number | null;
  status: string;
  qr_message_id?: number | null;
  expires_at: string;
  poll_count?: number | null;
  last_polled_at?: string | null;
  last_provider_status?: string | null;
  last_error?: string | null;
  credit_source?: string | null;
  credited_at?: string | null;
  created_at?: string | null;
};

export type CashiCreditSource = "webhook" | "user_button" | "cron";

export type CashiReconcileDeps = {
  db: Pick<SupabaseClient, "from" | "rpc">;
  checkStatus: (orderId: string) => Promise<CashiStatusResult>;
  messenger: TelegramMessenger;
  adminId: number | null;
  now?: () => number;
};

export type CashiReconcileOutcome =
  | { outcome: "credited"; amountIdr: number; totalAmount: number; balanceIdr: number | null }
  | { outcome: "already_credited"; amountIdr: number; balanceIdr: number | null }
  | { outcome: "expired"; reason: "provider_expired" | "timeout_20m" }
  | { outcome: "pending"; remainingMinutes: number; providerStatus: string }
  | { outcome: "mismatch"; providerStatus: string }
  | { outcome: "not_found" }
  | { outcome: "provider_error"; error: string };

export function buildCashiQrCaption(params: {
  amountIdr: number;
  feeIdr: number;
  totalAmount: number;
  orderId: string;
  expiresAt: Date;
}): string {
  const feeLine = params.feeIdr > 0 ? `\n🧾 Biaya QRIS: ${escapeHtml(formatRp(params.feeIdr))}` : "";
  return (
    `💳 <b>PEMBAYARAN QRIS (BERLAKU 20 MENIT)</b>\n\n` +
    `💵 Nominal saldo: ${escapeHtml(formatRp(params.amountIdr))}` +
    `${feeLine}\n` +
    `💰 Total bayar: <b>${escapeHtml(formatRp(params.totalAmount))}</b>\n` +
    `🆔 Order ID: ${htmlCode(params.orderId)}\n\n` +
    `💡 Pakai 1 HP? Simpan gambar QRIS ini, lalu unggah dari galeri di aplikasi DANA/GoPay/OVO/m-banking.\n` +
    `⏳ Berlaku <b>20 menit</b> (sampai ${escapeHtml(formatWibTime(params.expiresAt))}). Jika melewati batas waktu, QRIS otomatis hangus.\n\n` +
    `⚡ Saldo masuk <b>otomatis dalam hitungan detik</b> setelah pembayaran berhasil (atau tekan 🔄 Cek Status).`
  );
}

export function buildCashiCreditReceiptMessage(params: {
  amountIdr: number;
  totalAmount: number;
  orderId: string;
  balanceIdr: number | null;
}): string {
  const balanceLine = params.balanceIdr !== null ? `\n🏦 Saldo sekarang: ${escapeHtml(formatRp(params.balanceIdr))}` : "";
  return (
    `✅ <b>TOP UP BERHASIL!</b>\n\n` +
    `💵 Nominal masuk: ${escapeHtml(formatRp(params.amountIdr))}\n` +
    `💰 Total dibayar: ${escapeHtml(formatRp(params.totalAmount))}\n` +
    `🆔 Order ID: ${htmlCode(params.orderId)}` +
    `${balanceLine}\n\n` +
    `Saldo sudah otomatis ditambahkan ke akunmu.`
  );
}

export function buildCashiExpiredMessage(orderId: string): string {
  return (
    `⌛ Waktu top up 20 menit sudah habis.\n` +
    `🆔 Order ID: ${htmlCode(orderId)}\n\n` +
    `QRIS ini sudah hangus. Silakan buat top up baru lewat menu 💳 Top Up.`
  );
}

function sourceLabel(source: CashiCreditSource): string {
  if (source === "webhook") return "webhook instan";
  if (source === "user_button") return "tombol user";
  return "cron cadangan";
}

async function sendAdminSafely(
  messenger: TelegramMessenger,
  adminId: number | null,
  text: string
): Promise<void> {
  if (adminId === null) return;
  try {
    await messenger.sendMessage(adminId, text, undefined, "HTML");
  } catch (error) {
    console.error("Cashi admin Telegram notification failed:", sanitizeErrorMessage(error));
  }
}

async function sendUserSafely(
  messenger: TelegramMessenger,
  telegramId: number,
  text: string
): Promise<void> {
  try {
    await messenger.sendMessage(telegramId, text, undefined, "HTML");
  } catch (error) {
    console.error("Cashi user Telegram notification failed:", sanitizeErrorMessage(error));
  }
}

/** Atomically credit a verified Cashi.id order via gtc_credit_cashi_payment,
 * award first-topup referral bonus, delete QRIS photo, and notify user + admin.
 * Idempotent across concurrent webhook, user button, and cron invocations. */
export async function creditVerifiedCashiOrder(params: {
  db: Pick<SupabaseClient, "from" | "rpc">;
  messenger: TelegramMessenger;
  adminId: number | null;
  orderId: string;
  verifiedAmount: number;
  source: CashiCreditSource;
  notifyUserDirectly: boolean;
  qrMessageId?: number | null;
}): Promise<CashiReconcileOutcome> {
  const { data, error } = await params.db.rpc("gtc_credit_cashi_payment", {
    p_order_id: params.orderId,
    p_verified_amount: params.verifiedAmount > 0 ? params.verifiedAmount : null,
    p_credit_source: params.source
  });
  if (error) throw error;
  const result = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const status = String(result.status ?? "");

  if (status === "not_found") return { outcome: "not_found" };
  if (status === "amount_mismatch") return { outcome: "mismatch", providerStatus: "SETTLED" };

  const telegramId = Number(result.telegram_id);
  const amountIdr = Number(result.amount_idr);
  const totalAmount = Number(result.total_amount);
  const balanceIdr = result.balance_idr !== undefined && result.balance_idr !== null && Number.isSafeInteger(Number(result.balance_idr))
    ? Number(result.balance_idr)
    : null;

  if (status === "already_credited") {
    return { outcome: "already_credited", amountIdr, balanceIdr };
  }
  if (status !== "credited") {
    throw new Error(`Unexpected gtc_credit_cashi_payment status: ${status}`);
  }

  let qrMsgId = params.qrMessageId;
  if (qrMsgId === undefined) {
    try {
      const { data: row } = await params.db
        .from("gtc_cashi_payments")
        .select("qr_message_id")
        .eq("order_id", params.orderId)
        .maybeSingle();
      qrMsgId = row?.qr_message_id ?? null;
    } catch {
      qrMsgId = null;
    }
  }

  await deleteQrMessageSafely(params.messenger, telegramId, qrMsgId);
  await grantReferralFirstTopupAndNotify(params.db, params.messenger, telegramId, amountIdr);

  if (params.notifyUserDirectly) {
    await sendUserSafely(
      params.messenger,
      telegramId,
      buildCashiCreditReceiptMessage({
        amountIdr,
        totalAmount,
        orderId: params.orderId,
        balanceIdr
      })
    );
  }

  await sendAdminSafely(
    params.messenger,
    params.adminId,
    `✅ <b>TOP UP OTOMATIS BERHASIL (CASHI.ID)</b>\n\n` +
      `Pengguna: ${htmlCode(telegramId)}\n` +
      `Saldo masuk: ${escapeHtml(formatRp(amountIdr))}\n` +
      `Total bayar: ${escapeHtml(formatRp(totalAmount))}\n` +
      `Order ID: ${htmlCode(params.orderId)}\n` +
      `Sumber: ${escapeHtml(sourceLabel(params.source))}`
  );

  return { outcome: "credited", amountIdr, totalAmount, balanceIdr };
}

/** Reconcile a single pending Cashi.id order (from user Cek Status button or cron backup).
 * Always performs a final check at the 20-minute boundary before expiring. */
export async function reconcileCashiPayment(
  deps: CashiReconcileDeps,
  invoice: CashiPaymentRow,
  source: "user_button" | "cron"
): Promise<CashiReconcileOutcome> {
  const nowMs = deps.now ? deps.now() : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nextPollCount = Number(invoice.poll_count ?? 0) + 1;
  const expiryMs = Date.parse(invoice.expires_at);
  const isTimedOut = Number.isFinite(expiryMs) && nowMs >= expiryMs;
  const userId = Number(invoice.telegram_id);

  let statusRes: CashiStatusResult;
  try {
    statusRes = await deps.checkStatus(invoice.order_id);
  } catch (error) {
    const errText = sanitizeErrorMessage(error);
    await deps.db
      .from("gtc_cashi_payments")
      .update({
        poll_count: nextPollCount,
        last_polled_at: nowIso,
        last_error: errText
      })
      .eq("order_id", invoice.order_id)
      .eq("status", "pending");
    return { outcome: "provider_error", error: errText };
  }

  if (statusRes.orderId && statusRes.orderId !== invoice.order_id) {
    await deps.db
      .from("gtc_cashi_payments")
      .update({
        poll_count: nextPollCount,
        last_polled_at: nowIso,
        last_provider_status: statusRes.status,
        last_error: "order_id_mismatch"
      })
      .eq("order_id", invoice.order_id)
      .eq("status", "pending");
    return { outcome: "mismatch", providerStatus: statusRes.status };
  }

  if (statusRes.isPaid) {
    await deps.db
      .from("gtc_cashi_payments")
      .update({
        poll_count: nextPollCount,
        last_polled_at: nowIso,
        last_provider_status: statusRes.status,
        last_error: null
      })
      .eq("order_id", invoice.order_id)
      .eq("status", "pending");

    return creditVerifiedCashiOrder({
      db: deps.db,
      messenger: deps.messenger,
      adminId: deps.adminId,
      orderId: invoice.order_id,
      verifiedAmount: statusRes.amount,
      source,
      notifyUserDirectly: source === "cron",
      qrMessageId: invoice.qr_message_id
    });
  }

  if (statusRes.isExpiredOrFailed || isTimedOut) {
    const reason = statusRes.isExpiredOrFailed ? "provider_expired" : "timeout_20m";
    const { data: expiredRows, error: expireError } = await deps.db
      .from("gtc_cashi_payments")
      .update({
        status: "expired",
        poll_count: nextPollCount,
        last_polled_at: nowIso,
        last_provider_status: statusRes.status,
        last_error: null
      })
      .eq("order_id", invoice.order_id)
      .eq("status", "pending")
      .select("order_id");
    if (expireError) throw expireError;

    if (expiredRows?.length) {
      await deleteQrMessageSafely(deps.messenger, userId, invoice.qr_message_id);
      if (source === "cron") {
        await sendUserSafely(deps.messenger, userId, buildCashiExpiredMessage(invoice.order_id));
      }
    }
    return { outcome: "expired", reason };
  }

  await deps.db
    .from("gtc_cashi_payments")
    .update({
      poll_count: nextPollCount,
      last_polled_at: nowIso,
      last_provider_status: statusRes.status,
      last_error: null
    })
    .eq("order_id", invoice.order_id)
    .eq("status", "pending");

  return {
    outcome: "pending",
    remainingMinutes: getRemainingMinutes(expiryMs, nowMs),
    providerStatus: statusRes.status
  };
}

function cashiStatusBadge(status: string): string {
  switch (status) {
    case "credited": return "✅ credited";
    case "pending": return "⏳ pending";
    case "expired": return "⌛ expired";
    case "cancelled": return "❌ cancelled";
    default: return status;
  }
}

export function formatCashiLogMessage(rows: CashiPaymentRow[], filterLabel?: string): string {
  const title = filterLabel
    ? `📜 <b>LOG TOP UP CASHI.ID (${escapeHtml(filterLabel)})</b>`
    : "📜 <b>LOG TOP UP CASHI.ID (10 TERBARU)</b>";
  if (!rows.length) {
    return `${title}\n\nBelum ada data transaksi Cashi.id yang cocok.`;
  }

  const footer = `\n\nFilter: ${htmlCode("/cashi_log ID_USER")} atau ${htmlCode("/cashi_log ORDER_ID")}`;
  const entries: string[] = [];
  let totalLen = title.length + footer.length + 2;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const src = row.credit_source === "webhook"
      ? "webhook"
      : row.credit_source === "user_button"
        ? "tombol user"
        : row.credit_source === "cron"
          ? "cron"
          : "-";
    const parts = [
      `${i + 1}. ${escapeHtml(cashiStatusBadge(row.status))} | ${escapeHtml(formatRp(Number(row.amount_idr)))} (bayar ${escapeHtml(formatRp(Number(row.total_amount)))})`,
      `   User: ${htmlCode(row.telegram_id)} | Order: ${htmlCode(row.order_id)}`,
      `   Buat: ${escapeHtml(formatWibDateTime(row.created_at))} | Poll: ${Number(row.poll_count ?? 0)}x | Status: ${escapeHtml(row.last_provider_status ?? "-")}`,
      `   Cek terakhir: ${escapeHtml(formatWibDateTime(row.last_polled_at))} | Sumber: ${escapeHtml(src)}`
    ];
    if (row.last_error) parts.push(`   Error: ${escapeHtml(row.last_error)}`);
    const entry = parts.join("\n");
    if (totalLen + entry.length + 2 > 3950) break;
    entries.push(entry);
    totalLen += entry.length + 2;
  }

  return `${title}\n\n${entries.join("\n\n")}${footer}`;
}
