import type { SupabaseClient } from "@supabase/supabase-js";
import { escapeHtml } from "./bot-menu.js";

export const BROADCAST_SETTING_KEY = "bot_broadcast";
export const BROADCAST_STALE_SECONDS = 90;
export const BROADCAST_CONCURRENCY = 6;
const WAVE_PACING_MS = 330; // ~6 msgs / 330ms => ~15-18 msg/sec (safely under Telegram's 30/sec limit)
const CHECKPOINT_EVERY_WAVES = 4; // Save progress every ~24 recipients
const MAX_INLINE_RETRY_AFTER_SEC = 5;

export type BroadcastCampaign = {
  phase: "idle" | "confirm" | "processing" | "sending";
  campaignId?: string;
  mode?: "text" | "copy";
  text?: string;
  sourceChatId?: number;
  sourceMessageId?: number;
  previewLabel?: string;
  /** Scalable cursor mode (no giant targetIds array stored in DB). */
  totalTargets?: number;
  lastTelegramId?: number;
  retryIds?: number[];
  excludeAdminId?: number | null;
  processed?: number;
  /** Legacy compatibility if an older campaign still carries targetIds. */
  targetIds?: number[];
  cursor?: number;
  sent?: number;
  blocked?: number;
  failed?: number;
  lease?: string;
  updatedBy?: number;
  updatedAt?: string;
};

export type BroadcastDeliveryResult =
  | { status: "sent" }
  | { status: "blocked" }
  | { status: "rate_limited"; retryAfterSec: number }
  | { status: "failed" };

export type BroadcastSender = {
  sendText: (chatId: number, text: string) => Promise<BroadcastDeliveryResult>;
  copyMessage: (toChatId: number, fromChatId: number, messageId: number) => Promise<BroadcastDeliveryResult>;
  notifyAdmin: (text: string, replyMarkup?: unknown, parseMode?: "HTML") => Promise<void>;
};

export type BroadcastBatchOutcome = {
  status: "claimed_and_completed" | "claimed_and_paused" | "not_claimed" | "invalid";
  reason?: string;
  processedInBatch: number;
  processed: number;
  total: number;
  sent: number;
  blocked: number;
  failed: number;
  rateLimited?: boolean;
};

type BroadcastDb = Pick<SupabaseClient, "from" | "rpc">;

export function classifyTelegramSendError(httpStatus: number, description = "", retryAfter?: number): BroadcastDeliveryResult {
  const lower = description.toLowerCase();
  if (httpStatus === 429) {
    const sec = Number.isFinite(retryAfter) && Number(retryAfter) > 0 ? Math.ceil(Number(retryAfter)) : 5;
    return { status: "rate_limited", retryAfterSec: sec };
  }
  if (
    httpStatus === 403 ||
    (httpStatus === 400 && (
      lower.includes("chat not found") ||
      lower.includes("user is deactivated") ||
      lower.includes("bot was blocked") ||
      lower.includes("peer_id_invalid")
    ))
  ) {
    return { status: "blocked" };
  }
  return { status: "failed" };
}

export function extractGrammyErrorInfo(error: unknown): { status: number; description: string; retryAfter?: number } {
  if (!error || typeof error !== "object") return { status: 0, description: "" };
  const err = error as {
    error_code?: unknown;
    description?: unknown;
    parameters?: { retry_after?: unknown };
    message?: unknown;
  };
  const status = typeof err.error_code === "number" ? err.error_code : 0;
  const description = typeof err.description === "string"
    ? err.description
    : typeof err.message === "string" ? err.message : "";
  const retryAfter = typeof err.parameters?.retry_after === "number" ? err.parameters.retry_after : undefined;
  return { status, description, retryAfter };
}

export function createTelegramRestBroadcastSender(botToken: string, adminId: number | null): BroadcastSender {
  async function callTelegram(method: string, payload: Record<string, unknown>): Promise<BroadcastDeliveryResult> {
    try {
      const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000)
      });
      if (response.ok) return { status: "sent" };
      let description = "";
      let retryAfter: number | undefined;
      try {
        const json = (await response.json()) as { description?: string; parameters?: { retry_after?: number } };
        description = json.description ?? "";
        retryAfter = json.parameters?.retry_after;
      } catch { /* ignore JSON parse error */ }
      return classifyTelegramSendError(response.status, description, retryAfter);
    } catch {
      return { status: "failed" };
    }
  }

  return {
    sendText(chatId, text) {
      return callTelegram("sendMessage", { chat_id: chatId, text });
    },
    copyMessage(toChatId, fromChatId, messageId) {
      return callTelegram("copyMessage", { chat_id: toChatId, from_chat_id: fromChatId, message_id: messageId });
    },
    async notifyAdmin(text, replyMarkup, parseMode) {
      if (adminId === null) return;
      try {
        await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: adminId,
            text,
            ...(parseMode ? { parse_mode: parseMode } : {}),
            ...(replyMarkup ? { reply_markup: replyMarkup } : {})
          }),
          signal: AbortSignal.timeout(8000)
        });
      } catch (e) {
        console.error("Broadcast admin notification failed:", e);
      }
    }
  };
}

export async function getBroadcastCampaign(db: BroadcastDb): Promise<BroadcastCampaign> {
  const { data, error } = await db
    .from("gtc_bot_settings")
    .select("setting_value,updated_at")
    .eq("setting_key", BROADCAST_SETTING_KEY)
    .maybeSingle();
  if (error) throw error;
  const value = data?.setting_value as BroadcastCampaign | null | undefined;
  return value && typeof value.phase === "string"
    ? { ...value, updatedAt: typeof data?.updated_at === "string" ? data.updated_at : undefined }
    : { phase: "idle" };
}

export async function saveBroadcastCampaign(
  db: BroadcastDb,
  campaign: BroadcastCampaign,
  updatedBy?: number
): Promise<void> {
  const { error } = await db.from("gtc_bot_settings").upsert(
    {
      setting_key: BROADCAST_SETTING_KEY,
      setting_value: {
        ...campaign,
        ...(updatedBy !== undefined ? { updatedBy } : {})
      },
      updated_at: new Date().toISOString()
    },
    { onConflict: "setting_key" }
  );
  if (error) throw error;
}

export async function countActiveBroadcastRecipients(
  db: BroadcastDb,
  adminId: number | null
): Promise<number> {
  let query = db
    .from("gtc_users")
    .select("telegram_id", { count: "exact", head: true })
    .is("bot_blocked_at", null);
  if (adminId !== null) {
    query = query.neq("telegram_id", adminId);
  }
  const { count, error } = await query;
  if (error) throw error;
  return Number(count ?? 0);
}

async function fetchNextCursorTargets(
  db: BroadcastDb,
  lastTelegramId: number,
  excludeAdminId: number | null,
  limit: number
): Promise<number[]> {
  let query = db
    .from("gtc_users")
    .select("telegram_id")
    .is("bot_blocked_at", null)
    .gt("telegram_id", lastTelegramId)
    .order("telegram_id", { ascending: true })
    .limit(limit);
  if (excludeAdminId !== null) {
    query = query.neq("telegram_id", excludeAdminId);
  }
  const { data, error } = await query;
  if (error) throw error;
  const ids: number[] = [];
  for (const row of data ?? []) {
    const id = Number(row.telegram_id);
    if (Number.isSafeInteger(id) && id > 0) ids.push(id);
  }
  return ids;
}

async function markUsersBlockedSafely(db: BroadcastDb, blockedIds: number[]): Promise<void> {
  if (!blockedIds.length) return;
  try {
    await db
      .from("gtc_users")
      .update({ bot_blocked_at: new Date().toISOString() })
      .in("telegram_id", blockedIds);
  } catch (e) {
    console.error("Could not mark blocked broadcast recipients:", e);
  }
}

export function buildBroadcastProgressText(params: {
  processed: number;
  total: number;
  sent: number;
  blocked: number;
  failed: number;
  rateLimited?: boolean;
}): string {
  const displayTotal = Math.max(params.total, params.processed);
  const note = params.rateLimited
    ? "\n⚠️ Telegram sempat membatasi kecepatan kirim; sisa otomatis dilanjutkan pada tick berikutnya tanpa melewatkan pengguna."
    : "\n⏱ Sisa pengiriman akan dilanjutkan otomatis tiap ±1 menit oleh cron (±180–220 user/menit), atau tekan tombol di bawah untuk langsung lanjut.";
  return (
    `📣 <b>PROGRES BROADCAST: ${params.processed}/${displayTotal}</b>\n` +
    `• Terkirim: ${params.sent}\n` +
    `• Diblokir / tidak aktif: ${params.blocked}\n` +
    `• Gagal lain: ${params.failed}` +
    note
  );
}

export function buildBroadcastDoneText(params: {
  total: number;
  sent: number;
  blocked: number;
  failed: number;
}): string {
  return (
    `✅ <b>BROADCAST SELESAI</b>\n\n` +
    `Total diproses: ${params.total} pengguna aktif\n` +
    `• Terkirim: ${params.sent}\n` +
    `• Diblokir / tidak aktif: ${params.blocked} (otomatis dilewati di broadcast berikutnya)\n` +
    `• Gagal lain: ${params.failed}`
  );
}

function broadcastContinueKeyboard(campaignId: string) {
  return {
    inline_keyboard: [[
      { text: "➡️ Lanjutkan sekarang", callback_data: `broadcast_next_${campaignId}` },
      { text: "⏹ Batalkan sisa", callback_data: `broadcast_cancel_${campaignId}` }
    ]]
  };
}

async function deliverOne(sender: BroadcastSender, campaign: BroadcastCampaign, targetId: number): Promise<BroadcastDeliveryResult> {
  if (campaign.mode === "copy" && campaign.sourceChatId && campaign.sourceMessageId) {
    return sender.copyMessage(targetId, campaign.sourceChatId, campaign.sourceMessageId);
  }
  return sender.sendText(targetId, campaign.text ?? "");
}

/** Atomically claim and execute one scalable, bounded-concurrency broadcast batch.
 * Uses cursor-based streaming (telegram_id > lastTelegramId) + retryIds so
 * thousands of users are processed rapidly (~180-220/min on Vercel cron) with
 * tiny DB checkpoints, zero skipped users on 429, and automatic blocked-user filtering. */
export async function claimAndRunBroadcastBatch(params: {
  db: BroadcastDb;
  sender: BroadcastSender;
  campaignId?: string | null;
  allowedPhases: ("confirm" | "sending" | "processing")[];
  maxBatchSize: number;
  timeBudgetMs: number;
  concurrency?: number;
  notifyProgress?: boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<BroadcastBatchOutcome> {
  const now = params.now ?? (() => Date.now());
  const sleep = params.sleep ?? ((ms: number) => new Promise(resolve => setTimeout(resolve, ms)));
  const concurrency = Math.max(1, Math.min(10, params.concurrency ?? BROADCAST_CONCURRENCY));

  const { data: claimData, error: claimError } = await params.db.rpc("gtc_claim_broadcast_batch", {
    p_campaign_id: params.campaignId ?? null,
    p_allowed_phases: params.allowedPhases,
    p_stale_seconds: BROADCAST_STALE_SECONDS
  });
  if (claimError) throw claimError;

  const claim = claimData as { claimed?: boolean; reason?: string; campaign?: BroadcastCampaign } | null;
  if (!claim?.claimed || !claim.campaign) {
    return {
      status: "not_claimed",
      reason: claim?.reason ?? "unknown",
      processedInBatch: 0,
      processed: 0,
      total: 0,
      sent: 0,
      blocked: 0,
      failed: 0
    };
  }

  const campaign = claim.campaign;
  const validPayload =
    (campaign.mode === "copy" && !!campaign.sourceChatId && !!campaign.sourceMessageId) ||
    (typeof campaign.text === "string" && campaign.text.trim().length > 0);

  if (!campaign.campaignId || !validPayload) {
    await saveBroadcastCampaign(params.db, { phase: "idle" }, campaign.updatedBy);
    return {
      status: "invalid",
      reason: "invalid_payload",
      processedInBatch: 0,
      processed: 0,
      total: 0,
      sent: 0,
      blocked: 0,
      failed: 0
    };
  }

  const isLegacyArray = Array.isArray(campaign.targetIds) && campaign.targetIds.length > 0;
  let sent = Number(campaign.sent ?? 0);
  let blocked = Number(campaign.blocked ?? 0);
  let failed = Number(campaign.failed ?? 0);
  let processed = Number(campaign.processed ?? campaign.cursor ?? 0);
  let lastTelegramId = Number(campaign.lastTelegramId ?? 0);
  let retryIds: number[] = Array.isArray(campaign.retryIds) ? [...campaign.retryIds] : [];
  const excludeAdminId = typeof campaign.excludeAdminId === "number" ? campaign.excludeAdminId : null;
  const totalTargets = isLegacyArray
    ? campaign.targetIds!.length
    : Number(campaign.totalTargets ?? 0);

  // Prepare the work queue for this batch (drain any rate-limited retryIds first).
  let batchQueue: { id: number; fromRetry: boolean; legacyIndex?: number }[] = retryIds.map(id => ({
    id,
    fromRetry: true
  }));
  retryIds = [];

  const fetchLimit = Math.max(0, params.maxBatchSize - batchQueue.length);
  let reachedEndOfSource = false;

  if (isLegacyArray) {
    const startIdx = Number(campaign.cursor ?? 0);
    const slice = campaign.targetIds!.slice(startIdx, startIdx + fetchLimit);
    for (let i = 0; i < slice.length; i += 1) {
      batchQueue.push({ id: slice[i], fromRetry: false, legacyIndex: startIdx + i });
    }
    reachedEndOfSource = startIdx + slice.length >= campaign.targetIds!.length;
  } else if (fetchLimit > 0) {
    // Request fetchLimit + 1 to know immediately whether more users exist beyond this batch.
    const fetched = await fetchNextCursorTargets(params.db, lastTelegramId, excludeAdminId, fetchLimit + 1);
    if (fetched.length <= fetchLimit) {
      reachedEndOfSource = true;
      for (const id of fetched) batchQueue.push({ id, fromRetry: false });
    } else {
      reachedEndOfSource = false;
      for (let i = 0; i < fetchLimit; i += 1) batchQueue.push({ id: fetched[i], fromRetry: false });
    }
  }

  const startedAt = now();
  let queuePos = 0;
  let processedInBatch = 0;
  let wavesSinceCheckpoint = 0;
  let hitRateLimit = false;
  let pendingBlockedIds: number[] = [];
  let legacyCursor = Number(campaign.cursor ?? 0);

  while (queuePos < batchQueue.length) {
    if (queuePos > 0 && now() - startedAt >= params.timeBudgetMs) {
      break;
    }

    const waveItems = batchQueue.slice(queuePos, queuePos + concurrency);
    const waveStartMs = now();
    let waveResults = await Promise.all(
      waveItems.map(async item => ({ item, res: await deliverOne(params.sender, campaign, item.id) }))
    );

    // Handle Telegram 429 rate limits within the wave cleanly (retry inline if short, else preserve in retryIds).
    let rateLimited = waveResults.filter(r => r.res.status === "rate_limited");
    if (rateLimited.length > 0) {
      const maxRetrySec = Math.max(
        ...rateLimited.map(r => (r.res.status === "rate_limited" ? r.res.retryAfterSec : 5))
      );
      const waitMs = maxRetrySec * 1000 + 250;
      const remainingBudget = params.timeBudgetMs - (now() - startedAt);
      if (maxRetrySec <= MAX_INLINE_RETRY_AFTER_SEC && remainingBudget > waitMs + 1000) {
        await sleep(waitMs);
        const retried = await Promise.all(
          rateLimited.map(async entry => ({
            item: entry.item,
            res: await deliverOne(params.sender, campaign, entry.item.id)
          }))
        );
        const retryMap = new Map(retried.map(r => [r.item.id, r.res]));
        waveResults = waveResults.map(r => retryMap.has(r.item.id) ? { item: r.item, res: retryMap.get(r.item.id)! } : r);
        rateLimited = waveResults.filter(r => r.res.status === "rate_limited");
      }
    }

    for (const { item, res } of waveResults) {
      if (res.status === "rate_limited") {
        retryIds.push(item.id);
        hitRateLimit = true;
      } else {
        if (res.status === "sent") sent += 1;
        else if (res.status === "blocked") {
          blocked += 1;
          pendingBlockedIds.push(item.id);
        } else {
          failed += 1;
        }
        processed += 1;
        processedInBatch += 1;
      }
      if (!item.fromRetry) {
        if (isLegacyArray && item.legacyIndex !== undefined) {
          legacyCursor = Math.max(legacyCursor, item.legacyIndex + 1);
        } else {
          lastTelegramId = Math.max(lastTelegramId, item.id);
        }
      }
    }

    queuePos += waveItems.length;
    wavesSinceCheckpoint += 1;

    if (hitRateLimit) {
      // Preserve any unprocessed items that came from retryIds before breaking.
      for (let i = queuePos; i < batchQueue.length; i += 1) {
        if (batchQueue[i].fromRetry) retryIds.push(batchQueue[i].id);
      }
      break;
    }

    if (wavesSinceCheckpoint >= CHECKPOINT_EVERY_WAVES && queuePos < batchQueue.length) {
      await markUsersBlockedSafely(params.db, pendingBlockedIds);
      pendingBlockedIds = [];
      await saveBroadcastCampaign(
        params.db,
        {
          ...campaign,
          phase: "processing",
          processed,
          sent,
          blocked,
          failed,
          lastTelegramId,
          retryIds,
          ...(isLegacyArray ? { cursor: legacyCursor } : {})
        },
        campaign.updatedBy
      );
      wavesSinceCheckpoint = 0;
    }

    if (queuePos < batchQueue.length) {
      const elapsedWave = now() - waveStartMs;
      const paceWait = WAVE_PACING_MS - elapsedWave;
      if (paceWait > 0 && now() - startedAt + paceWait < params.timeBudgetMs) {
        await sleep(paceWait);
      }
    }
  }

  // If time budget stopped before draining all retry items from the front of the queue, preserve them.
  if (!hitRateLimit && queuePos < batchQueue.length) {
    for (let i = queuePos; i < batchQueue.length; i += 1) {
      if (batchQueue[i].fromRetry) retryIds.push(batchQueue[i].id);
    }
  }

  await markUsersBlockedSafely(params.db, pendingBlockedIds);

  const drainedBatchQueue = queuePos >= batchQueue.length;
  const isCompleted = drainedBatchQueue && reachedEndOfSource && retryIds.length === 0;

  if (isCompleted) {
    await saveBroadcastCampaign(params.db, { phase: "idle" }, campaign.updatedBy);
    await params.sender.notifyAdmin(
      buildBroadcastDoneText({ total: processed, sent, blocked, failed }),
      undefined,
      "HTML"
    );
    return {
      status: "claimed_and_completed",
      processedInBatch,
      processed,
      total: Math.max(totalTargets, processed),
      sent,
      blocked,
      failed
    };
  }

  await saveBroadcastCampaign(
    params.db,
    {
      ...campaign,
      phase: "sending",
      processed,
      sent,
      blocked,
      failed,
      lastTelegramId,
      retryIds,
      ...(isLegacyArray ? { cursor: legacyCursor } : {})
    },
    campaign.updatedBy
  );

  if (params.notifyProgress) {
    await params.sender.notifyAdmin(
      buildBroadcastProgressText({
        processed,
        total: Math.max(totalTargets, processed),
        sent,
        blocked,
        failed,
        rateLimited: hitRateLimit
      }),
      broadcastContinueKeyboard(campaign.campaignId),
      "HTML"
    );
  }

  return {
    status: "claimed_and_paused",
    processedInBatch,
    processed,
    total: Math.max(totalTargets, processed),
    sent,
    blocked,
    failed,
    rateLimited: hitRateLimit
  };
}

export function formatBroadcastPreviewText(params: {
  mode: "text" | "copy";
  text?: string;
  previewLabel?: string;
  targetCount: number;
}): string {
  const body = params.mode === "copy"
    ? `📎 Konten: ${escapeHtml(params.previewLabel || "Salinan pesan yang dibalas")}`
    : escapeHtml(params.text ?? "");
  return (
    `📣 <b>PRATINJAU BROADCAST</b>\n\n` +
    `${body}\n\n` +
    `👥 Penerima aktif: <b>${params.targetCount}</b> pengguna (akun yang memblokir bot otomatis dilewati).\n` +
    `⚡ Pengiriman paralel aman (±180–220 user/menit); sisa otomatis dilanjutkan oleh cron sampai selesai.\n\n` +
    `Kirim sekarang?`
  );
}
