import { timingSafeEqual } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { GetcontactError, normalizeIndonesianPhone, type GetcontactTags } from './getcontact-client.js';
import { recordCompletedCheckAndNotify, sendPendingCheckUsageAlert } from './check-usage-alert.js';

export function automationEnabled(mode: string | undefined, userId: number, adminId: number | null): boolean {
  return mode === 'all' || (mode === 'admin' && adminId !== null && userId === adminId);
}

export function workerAuthorized(header: unknown, secret: string | undefined): boolean {
  if (typeof header !== 'string' || !secret || secret.length < 32) return false;
  const a = Buffer.from(header); const b = Buffer.from(`Bearer ${secret}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

function safeRpcErrorContext(error: unknown): string {
  if (!error || typeof error !== 'object') return 'code=unknown, status=unknown';
  const value = error as { code?: unknown; status?: unknown };
  const code = typeof value.code === 'string' && /^[A-Z0-9_]{1,24}$/.test(value.code) ? value.code : 'unknown';
  const status = typeof value.status === 'number' && Number.isInteger(value.status) ? String(value.status) : 'unknown';
  return `code=${code}, status=${status}`;
}

class InvalidCheckResult extends Error {
  constructor(public readonly reason: 'empty_result' | 'invalid_result') { super(reason); }
}

function validatedTagText(phone: string, result: GetcontactTags): string {
  if (normalizeIndonesianPhone(phone) !== normalizeIndonesianPhone(result.phone) || !Array.isArray(result.tags)) {
    throw new InvalidCheckResult('invalid_result');
  }
  if (!result.tags.length) throw new InvalidCheckResult('empty_result');
  const tags = result.tags.map(tag => {
    if (typeof tag !== 'string' || !tag.trim()) throw new InvalidCheckResult('invalid_result');
    const clean = tag.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim();
    if (!clean) throw new InvalidCheckResult('invalid_result');
    return clean;
  });
  return `Daftar tag (${tags.length}):\n` + tags.map((tag, i) => `${i + 1}. ${tag}`).join('\n');
}

export function formatTagResult(phone: string, result: GetcontactTags): string {
  const text = validatedTagText(phone, result);
  // The existing audited finish RPC accepts 2500 characters. Never silently
  // truncate tags and charge for a partial result.
  if (text.length > 2500) throw new InvalidCheckResult('invalid_result');
  return text;
}

export function prepareTagResult(phone: string, result: GetcontactTags): { text: string; document?: string } {
  const text = validatedTagText(phone, result);
  if (text.length <= 2500) return { text };
  if (text.length > 200000) throw new InvalidCheckResult('invalid_result');
  return {
    text: `Daftar ${result.tags.length} tag yang diterima tersedia lengkap pada lampiran TXT.`,
    document: text
  };
}

type Dependencies = {
  db: Pick<SupabaseClient, 'rpc'> & Partial<Pick<SupabaseClient, 'from'>>;
  getTags: (phone: string) => Promise<GetcontactTags>;
  sendResult: (chatId: number, text: string, document?: string, replyMarkup?: unknown) => Promise<void>;
  notifyAdmin?: (text: string) => Promise<void>;
  adminOnlyId?: number;
  queueMode?: 'standard' | 'instant';
  /** Automatically cancel permanently failed jobs (no balance/quota deducted)
   * and notify both user and admin so requests never hang silently in manual. */
  autoCancelOnFailure?: boolean;
};

export const RESULT_QUICK_ACTIONS_KEYBOARD = {
  inline_keyboard: [
    [
      { text: '💳 Top Up Saldo', callback_data: 'topup' },
      { text: '👥 Undang Teman', callback_data: 'referral' }
    ],
    [{ text: '🔎 Cek Nomor Lagi', callback_data: 'check' }]
  ]
};

async function buildLowBalanceHint(
  db: Dependencies['db'],
  telegramId: number
): Promise<string> {
  if (!db.from) return '';
  try {
    const { data, error } = await db
      .from('gtc_wallets')
      .select('balance_idr,free_checks')
      .eq('telegram_id', telegramId)
      .maybeSingle();
    if (error || !data) return '';
    const balance = Number(data.balance_idr ?? 0);
    const freeChecks = Number(data.free_checks ?? 0);
    if (Number.isSafeInteger(freeChecks) && freeChecks <= 0 && Number.isSafeInteger(balance) && balance < 1000) {
      return `\n\n💡 Saldo kamu tersisa Rp${balance.toLocaleString('id-ID')}. Ketuk 💳 Top Up Saldo atau 👥 Undang Teman untuk dapat cek gratis!`;
    }
    return '';
  } catch {
    return '';
  }
}

function userCancellationText(params: {
  id: string;
  phone: string;
  detailReason: 'blocked' | 'quota' | 'auth' | 'timeout' | 'network' | 'provider' | 'invalid_result';
}): string {
  const explanation =
    params.detailReason === 'blocked'
      ? 'Nomor ini membatasi pencarian atau tidak tersedia dari penyedia layanan.'
      : params.detailReason === 'quota' || params.detailReason === 'auth'
        ? 'Layanan cek nomor sedang dalam pemeliharaan atau gangguan sementara.'
        : params.detailReason === 'timeout' || params.detailReason === 'network'
          ? 'Layanan sedang sibuk atau terjadi gangguan jaringan sementara.'
          : 'Permintaan cek nomor belum dapat diproses saat ini.';
  return (
    `⚠️ CEK NOMOR DIBATALKAN\n` +
    `ID: ${params.id}\n` +
    `Nomor: ${params.phone}\n\n` +
    `${explanation}\n` +
    `Saldo/kuota Anda tidak dipotong.` +
    (params.detailReason === 'blocked' ? '' : ' Silakan coba lagi beberapa saat lagi.')
  );
}

async function autoCancelIfManual(
  deps: Dependencies,
  job: { id: string; telegram_id: unknown; phone: string },
  detailReason: 'blocked' | 'quota' | 'auth' | 'timeout' | 'network' | 'provider' | 'invalid_result',
  wasRetryable: boolean,
  isQuotaLimited: boolean
): Promise<boolean> {
  if (!deps.autoCancelOnFailure || !deps.db.from) return false;

  // If the failure was retryable, only cancel once gtc_fail_auto_check has actually
  // exhausted retries and moved the job into 'manual'.
  if (wasRetryable) {
    try {
      const { data: jobRow, error: jobLookupError } = await deps.db
        .from('gtc_auto_jobs')
        .select('state')
        .eq('request_id', job.id)
        .maybeSingle();
      if (jobLookupError || !jobRow || jobRow.state !== 'manual') {
        return false;
      }
    } catch {
      return false;
    }
  }

  try {
    const { data: cancelled, error: cancelError } = await deps.db
      .from('gtc_manual_checks')
      .update({ status: 'cancelled' })
      .eq('id', job.id)
      .eq('status', 'pending')
      .select('id,telegram_id');
    if (cancelError || !cancelled?.length) return false;

    const userId = Number(job.telegram_id);
    if (Number.isSafeInteger(userId) && userId > 0) {
      try {
        await deps.sendResult(
          userId,
          userCancellationText({ id: String(job.id), phone: String(job.phone), detailReason })
        );
      } catch {
        console.error('Auto-cancel user notification failed');
      }
    }

    if (!isQuotaLimited && deps.notifyAdmin) {
      try {
        await deps.notifyAdmin(
          `⚠️ CEK OTOMATIS GAGAL — DIBATALKAN OTOMATIS\n` +
            `ID: ${job.id}\n` +
            `User: ${Number.isSafeInteger(userId) ? userId : 'tidak tersedia'}\n` +
            `Alasan: ${detailReason}\n\n` +
            `Permintaan otomatis dibatalkan tanpa potongan saldo/kuota dan pengguna sudah diberi tahu.`
        );
      } catch {
        console.error('Auto-cancel admin notification failed');
      }
    }

    return true;
  } catch {
    console.error('Auto-cancel failed check update error');
    return false;
  }
}

export async function processCheckTick(deps: Dependencies): Promise<{ status: string }> {
  async function rpc(name: string, args: Record<string, unknown>) {
    const response = await deps.db.rpc(name, args);
    if (response.error) {
      console.error(`Supabase RPC ${name} failed (${safeRpcErrorContext(response.error)})`);
      throw new Error('Worker database operation failed');
    }
    return response.data;
  }
  const filter = { p_telegram_id: deps.adminOnlyId ?? null };
  // Delivery retries never invoke GetContact or the billing function. A newly
  // completed lookup is also delivered in the same worker invocation below,
  // avoiding an extra cron interval between lookup and Telegram delivery.
  async function deliver(delivery: any): Promise<{ status: string }> {
    let sent = false;
    try {
      const userId = Number(delivery.telegram_id);
      if (!Number.isSafeInteger(userId) || userId <= 0 || typeof delivery.result !== 'string') throw new Error();
      const cost = delivery.used_free_check ? '1 kuota gratis' : `Rp${Number(delivery.charged_idr).toLocaleString('id-ID')}`;
      const document = delivery.document == null ? undefined : delivery.document;
      if (document !== undefined && (typeof document !== 'string' || document.length > 200000 || !document.trim())) throw new Error();
      const lowBalanceHint = await buildLowBalanceHint(deps.db, userId);
      const baseText = `✅ HASIL CEK NOMOR\nID: ${delivery.id}\nNomor: ${delivery.phone}\n\n${delivery.result}\n\nBiaya: ${cost}`;
      // Keep caption/message safely under Telegram's limit (1024 for document caption, 4096 for message).
      const maxLen = document !== undefined ? 1024 : 4096;
      const finalText = lowBalanceHint && baseText.length + lowBalanceHint.length <= maxLen
        ? `${baseText}${lowBalanceHint}`
        : baseText;
      await deps.sendResult(userId, finalText, document, RESULT_QUICK_ACTIONS_KEYBOARD);
      sent = true;
    } catch { /* Ack failure leaves a bounded retry; never log contact content. */ }
    const ack = await rpc('gtc_ack_check_delivery', { p_id: delivery.id, p_lease: delivery.lease, p_sent: sent });
    if (sent && ack) {
      if (!deps.notifyAdmin) {
        console.error('Result reached user, but admin notification callback is not configured');
      } else {
      try {
        const userId = Number(delivery.telegram_id);
        const cost = delivery.used_free_check
          ? '1 kuota gratis'
          : `Rp${Number(delivery.charged_idr).toLocaleString('id-ID')}`;
        await deps.notifyAdmin?.(
          `✅ HASIL CEK OTOMATIS TERKIRIM KE PENGGUNA\n` +
          `ID permintaan: ${delivery.id}\n` +
          `User Telegram: ${Number.isSafeInteger(userId) ? userId : 'tidak tersedia'}\n` +
          `Biaya/kuota: ${cost}`
        );
      } catch {
        // Do not retry a user delivery or its billing just because an admin alert failed.
        console.error('Result reached user, but Telegram admin notification failed; check ADMIN_TELEGRAM_ID and bot access');
      }
      }
    }
    return { status: ack ? (sent ? 'delivered' : 'delivery_retry') : 'delivery_stale' };
  }
  // Retry a previously queued alert even when this worker tick has no lookup job.
  if (deps.notifyAdmin) {
    try { await sendPendingCheckUsageAlert(deps.db, deps.notifyAdmin); }
    catch { console.error('Monthly check usage alert retry failed'); }
  }
  const delivery = await rpc('gtc_claim_check_delivery_v2', filter);
  if (delivery) return deliver(delivery);
  const job = await rpc(deps.queueMode === 'instant' ? 'gtc_claim_auto_check_instant' : 'gtc_claim_auto_check', filter);
  if (!job) return { status: 'idle' };
  if (job.fallback === true) {
    try {
      await deps.sendResult(Number(job.telegram_id),
        `ℹ️ Worker cek instan sedang tidak tersedia. Permintaan ${job.id} dialihkan ke proses standar. Tarif disesuaikan menjadi Rp1.000; belum ada potongan saldo atau kuota.`);
    } catch { /* A status-message failure must not block the safe standard retry. */ }
  }
  let result: ReturnType<typeof prepareTagResult> | undefined;
  let emptyTags = false;
  try {
    const tagResult = await deps.getTags(job.phone);
    if (normalizeIndonesianPhone(job.phone) !== normalizeIndonesianPhone(tagResult.phone) || !Array.isArray(tagResult.tags)) {
      throw new InvalidCheckResult('invalid_result');
    }
    if (tagResult.tags.length === 0) emptyTags = true;
    else result = prepareTagResult(job.phone, tagResult);
  } catch (error) {
    const isBlockedByProvider = error instanceof Error && /membatasi hasil|memerlukan verifikasi/i.test(error.message);
    const reason = error instanceof InvalidCheckResult ? error.reason
      : isBlockedByProvider ? 'provider'
      : error instanceof GetcontactError ? (error.httpStatus === 403 || error.errorCode.startsWith('403') ? 'auth' : 'provider')
      : error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network';
    const retry = reason === 'timeout' || reason === 'network' || (error instanceof GetcontactError && error.httpStatus >= 500);
    await rpc('gtc_fail_auto_check', { p_id: job.id, p_lease: job.lease, p_reason: reason, p_retry: retry });

    const isQuotaLimited = error instanceof GetcontactError && error.quotaLimited;
    const detailReason = isQuotaLimited ? 'quota'
      : isBlockedByProvider ? 'blocked'
      : reason === 'auth' ? 'auth'
      : reason === 'timeout' ? 'timeout'
      : reason === 'network' ? 'network'
      : reason === 'invalid_result' ? 'invalid_result'
      : 'provider';

    const autoCancelled = await autoCancelIfManual(deps, job, detailReason, retry, isQuotaLimited);

    if (isQuotaLimited) {
      try {
        await deps.notifyAdmin?.(
          `⚠️ Getcontact melaporkan batas kuota pencarian/akses tag tercapai (HTTP ${error.httpStatus}, kode ${error.errorCode}).\n` +
          `Permintaan ${job.id} ${autoCancelled ? 'otomatis dibatalkan (pengguna sudah diberi tahu)' : 'dipindahkan ke pemeriksaan manual'} dan tidak dikenai biaya.\n\n` +
          `Periksa sisa kuota/periode reset di aplikasi atau paket resmi Getcontact. Untuk mencegah permintaan otomatis berulang, pause GTC Worker di cron-job.org atau ubah CHECK_AUTOMATION_MODE menjadi manual di Vercel sampai kuota tersedia.`
        );
      } catch { /* An alert failure must not change the request's no-charge fallback. */ }
      return { status: autoCancelled ? 'quota_limit_cancelled' : 'quota_limit_manual' };
    }
    if (autoCancelled) {
      return { status: 'failed_cancelled' };
    }
    return { status: retry ? 'lookup_retry_or_manual' : 'manual_review' };
  }

  if (emptyTags) {
    // An empty, validated tag array is a completed no-result lookup. Record it
    // without charging or consuming a free check, then deliver through the outbox.
    const outcome = await rpc('gtc_complete_empty_auto_check_no_charge', { p_id: job.id, p_lease: job.lease });
    if (!['completed', 'already_completed'].includes(outcome?.status)) return { status: 'manual_or_stale' };
    if (deps.notifyAdmin) {
      try { await recordCompletedCheckAndNotify(deps.db, String(job.id), deps.notifyAdmin); }
      catch { console.error('Monthly check usage could not be recorded or notified'); }
    }
    const readyDelivery = await rpc('gtc_claim_check_delivery_v2', filter);
    return readyDelivery ? deliver(readyDelivery) : { status: 'result_queued' };
  }
  if (!result) return { status: 'invalid_result' };

  // Do not catch an unknown commit outcome and run billing again. A future tick
  // recovers the existing job/outbox; the RPC guards stale leases and request ID.
  const outcome = await rpc(result.document ? 'gtc_complete_auto_check_v2' : 'gtc_complete_auto_check', {
    p_id: job.id, p_lease: job.lease, p_result: result.text,
    ...(result.document ? { p_full_result: result.document } : {})
  });
  if (!['completed', 'already_completed'].includes(outcome?.status)) return { status: 'manual_or_stale' };

  if (outcome.referral_bonus === true) {
    const referrerId = Number(outcome.referrer_telegram_id);
    if (Number.isSafeInteger(referrerId) && referrerId > 0) {
      try {
        await deps.sendResult(
          referrerId,
          '🎁 Bonus referral masuk! Pengguna baru yang kamu undang telah menyelesaikan cek pertamanya. Kamu mendapat 1 kuota cek gratis.'
        );
      } catch { console.error('Referral bonus was credited, but its notification could not be delivered'); }
    }
  }

  // Count only completed results; unique request IDs make retries idempotent.
  if (deps.notifyAdmin) {
    try { await recordCompletedCheckAndNotify(deps.db, String(job.id), deps.notifyAdmin); }
    catch { console.error('Monthly check usage could not be recorded or notified'); }
  }

  // Claim only this tick's next eligible outbox item; retries remain safe because
  // claiming/delivery does not run lookup or billing a second time.
  const readyDelivery = await rpc('gtc_claim_check_delivery_v2', filter);
  return readyDelivery ? deliver(readyDelivery) : { status: 'result_queued' };
}
