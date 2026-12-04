import type { VercelRequest, VercelResponse } from "@vercel/node";
import { timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { getSibagiPaymentStatus } from "../src/sibagi.js";
import { checkCashiStatus } from "../src/cashi.js";
import {
  CASHI_PAYMENT_SELECT,
  reconcileCashiPayment,
  type CashiPaymentRow
} from "../src/cashi-payment.js";
import {
  SIBAGI_LATE_LOOKBACK_MS,
  SIBAGI_LATE_RECHECK_INTERVAL_MS,
  SIBAGI_PAYMENT_SELECT,
  checkLatePaidExpiredInvoice,
  createTelegramRestMessenger,
  getSibagiAutoCreditMaxIdr,
  reconcileSibagiPayment,
  type SibagiPaymentRow
} from "../src/sibagi-payment.js";
import {
  claimAndRunBroadcastBatch,
  createTelegramRestBroadcastSender
} from "../src/broadcast.js";

const CRON_TIME_BUDGET_MS = 45_000;
const LATE_CHECK_MIN_REMAINING_MS = 8_000;
const BROADCAST_MIN_REMAINING_MS = 10_000;
const PENDING_BATCH_LIMIT = 25;
const LATE_BATCH_LIMIT = 5;
const CRON_BROADCAST_BATCH_LIMIT = 220;

function authorized(header: unknown, secret: string | undefined): boolean {
  if (typeof header !== "string" || !secret) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(`Bearer ${secret}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  if (!authorized(req.headers.authorization, process.env.CRON_SECRET)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const botToken = process.env.BOT_TOKEN;
  if (!url || !key || !botToken) return res.status(500).json({ error: "Missing env" });

  const adminRaw = process.env.ADMIN_TELEGRAM_ID ?? "";
  const adminId = /^\d+$/.test(adminRaw) ? Number(adminRaw) : null;
  const autoCreditMaxIdr = getSibagiAutoCreditMaxIdr();

  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const messenger = createTelegramRestMessenger(botToken);
  const startedAt = Date.now();

  const { data: rows, error } = await db
    .from("gtc_sibagi_payments")
    .select(SIBAGI_PAYMENT_SELECT)
    .eq("status", "pending")
    .order("last_polled_at", { ascending: true, nullsFirst: true })
    .order("created_at", { ascending: true })
    .limit(PENDING_BATCH_LIMIT);
  if (error) {
    console.error("Sibagi cron lookup failed:", error);
    return res.status(500).json({ error: "Database lookup failed" });
  }

  let credited = 0;
  let reviewed = 0;
  let expired = 0;
  let pending = 0;
  let failures = 0;
  let checked = 0;
  let stoppedForBudget = false;

  for (const row of (rows ?? []) as SibagiPaymentRow[]) {
    if (Date.now() - startedAt >= CRON_TIME_BUDGET_MS) {
      stoppedForBudget = true;
      break;
    }
    checked++;
    try {
      const result = await reconcileSibagiPayment(
        {
          db,
          getPaymentStatus: (id) => getSibagiPaymentStatus(id, 9000),
          messenger,
          adminId,
          autoCreditMaxIdr
        },
        row,
        "cron"
      );
      switch (result.outcome) {
        case "credited":
        case "already_credited":
          credited++;
          break;
        case "review":
          reviewed++;
          break;
        case "expired":
          expired++;
          break;
        case "pending":
          pending++;
          break;
        case "mismatch":
        case "provider_error":
          failures++;
          break;
        case "cancelled":
          break;
      }
    } catch (e) {
      failures++;
      console.error("Sibagi cron item failed", String(row.payment_id), e);
    }
  }

  // Safety check: detect late payments made from screenshots after the 15-minute bot cutoff.
  let lateChecked = 0;
  let lateAlerts = 0;
  if (!stoppedForBudget && CRON_TIME_BUDGET_MS - (Date.now() - startedAt) >= LATE_CHECK_MIN_REMAINING_MS) {
    const lookbackIso = new Date(Date.now() - SIBAGI_LATE_LOOKBACK_MS).toISOString();
    const recheckCutoffIso = new Date(Date.now() - SIBAGI_LATE_RECHECK_INTERVAL_MS).toISOString();
    const { data: expiredRows, error: lateLookupError } = await db
      .from("gtc_sibagi_payments")
      .select(SIBAGI_PAYMENT_SELECT)
      .eq("status", "expired")
      .is("late_payment_alerted_at", null)
      .gte("created_at", lookbackIso)
      .or(`last_polled_at.is.null,last_polled_at.lt.${recheckCutoffIso}`)
      .order("last_polled_at", { ascending: true, nullsFirst: true })
      .limit(LATE_BATCH_LIMIT);

    if (lateLookupError) {
      console.error("Sibagi late-payment lookup failed:", lateLookupError);
    } else {
      for (const row of (expiredRows ?? []) as SibagiPaymentRow[]) {
        if (Date.now() - startedAt >= CRON_TIME_BUDGET_MS) {
          stoppedForBudget = true;
          break;
        }
        lateChecked++;
        try {
          const outcome = await checkLatePaidExpiredInvoice(
            {
              db,
              getPaymentStatus: (id) => getSibagiPaymentStatus(id, 8000),
              messenger,
              adminId
            },
            row
          );
          if (outcome === "late_paid_alerted") lateAlerts++;
        } catch (e) {
          console.error("Sibagi late-payment check failed", String(row.payment_id), e);
        }
      }
    }
  }

  // Backup polling & 20-minute auto-expiry for Cashi.id pending orders (only runs when CASHI_API_KEY is set).
  let cashiChecked = 0;
  let cashiCredited = 0;
  let cashiExpired = 0;
  let cashiPending = 0;
  let cashiFailures = 0;
  if (!stoppedForBudget && process.env.CASHI_API_KEY?.trim() && CRON_TIME_BUDGET_MS - (Date.now() - startedAt) >= 8_000) {
    const { data: cashiRows, error: cashiLookupError } = await db
      .from("gtc_cashi_payments")
      .select(CASHI_PAYMENT_SELECT)
      .eq("status", "pending")
      .order("last_polled_at", { ascending: true, nullsFirst: true })
      .order("created_at", { ascending: true })
      .limit(PENDING_BATCH_LIMIT);

    if (cashiLookupError) {
      console.error("Cashi cron lookup failed:", cashiLookupError);
    } else {
      for (const row of (cashiRows ?? []) as CashiPaymentRow[]) {
        if (Date.now() - startedAt >= CRON_TIME_BUDGET_MS) {
          stoppedForBudget = true;
          break;
        }
        cashiChecked++;
        try {
          const outcome = await reconcileCashiPayment(
            {
              db,
              checkStatus: (id) => checkCashiStatus(id, { timeoutMs: 9000 }),
              messenger,
              adminId
            },
            row,
            "cron"
          );
          if (outcome.outcome === "credited" || outcome.outcome === "already_credited") cashiCredited++;
          else if (outcome.outcome === "expired") cashiExpired++;
          else if (outcome.outcome === "pending") cashiPending++;
          else cashiFailures++;
        } catch (e) {
          cashiFailures++;
          console.error("Cashi cron item failed", String(row.order_id), e);
        }
      }
    }
  }

  // Auto-continue any pending broadcast campaign in background within remaining time budget.
  let broadcastStatus = "idle";
  let broadcastProcessed = 0;
  const remainingForBroadcast = CRON_TIME_BUDGET_MS - (Date.now() - startedAt);
  if (!stoppedForBudget && remainingForBroadcast >= BROADCAST_MIN_REMAINING_MS) {
    try {
      const broadcastSender = createTelegramRestBroadcastSender(botToken, adminId);
      const bOutcome = await claimAndRunBroadcastBatch({
        db,
        sender: broadcastSender,
        campaignId: null,
        allowedPhases: ["sending", "processing"],
        maxBatchSize: CRON_BROADCAST_BATCH_LIMIT,
        timeBudgetMs: Math.min(22_000, remainingForBroadcast - 1000),
        notifyProgress: false
      });
      broadcastStatus = bOutcome.status === "not_claimed" ? (bOutcome.reason ?? "idle") : bOutcome.status;
      broadcastProcessed = bOutcome.processedInBatch;
    } catch (e) {
      broadcastStatus = "error";
      console.error("Broadcast cron continuation failed:", e);
    }
  }

  return res.status(200).json({
    checked,
    credited,
    reviewed,
    expired,
    pending,
    lateChecked,
    lateAlerts,
    failures,
    cashiChecked,
    cashiCredited,
    cashiExpired,
    cashiPending,
    cashiFailures,
    autoCreditMaxIdr,
    stoppedForBudget,
    creditAutomated: true,
    broadcastStatus,
    broadcastProcessed
  });
}
