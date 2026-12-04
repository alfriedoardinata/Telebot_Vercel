import type { VercelRequest, VercelResponse } from "@vercel/node";
import { createClient } from "@supabase/supabase-js";
import { verifyCashiWebhook } from "../src/cashi.js";
import {
  buildCashiExpiredMessage,
  creditVerifiedCashiOrder
} from "../src/cashi-payment.js";
import {
  createTelegramRestMessenger,
  deleteQrMessageSafely
} from "../src/sibagi-payment.js";

export const config = {
  api: {
    bodyParser: false
  }
};

async function readRawBody(req: VercelRequest): Promise<string> {
  if (typeof req.body === "string") return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString("utf8");
  if (req.body && typeof req.body === "object") return JSON.stringify(req.body);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    total += buf.length;
    if (total > 64 * 1024) throw new Error("Payload too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function extractSignatureHeader(req: VercelRequest): string | undefined {
  const candidates = [
    req.headers["x-cashi-signature"],
    req.headers["x-webhook-signature"],
    req.headers["x-signature"],
    req.headers["x-hub-signature-256"]
  ];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim()) return val.trim();
    if (Array.isArray(val) && val[0]?.trim()) return val[0].trim();
  }
  return undefined;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  let rawBody: string;
  try {
    rawBody = await readRawBody(req);
  } catch (err) {
    return res.status(400).json({ ok: false, error: err instanceof Error ? err.message : "Invalid body" });
  }

  const signature = extractSignatureHeader(req);
  const verified = verifyCashiWebhook(rawBody, signature, process.env.CASHI_WEBHOOK_KEY);
  if (!verified.valid) {
    console.warn("Cashi webhook rejected:", verified.reason);
    return res.status(401).json({ ok: false, error: verified.reason });
  }

  if (verified.isTest) {
    return res.status(200).json({ ok: true, test: true, orderId: verified.orderId });
  }

  if (!verified.orderId) {
    return res.status(200).json({ ok: true, status: "ignored_no_order_id" });
  }

  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const botToken = process.env.BOT_TOKEN;
  if (!url || !key || !botToken) {
    return res.status(500).json({ ok: false, error: "Server configuration incomplete" });
  }

  const adminRaw = process.env.ADMIN_TELEGRAM_ID ?? "";
  const adminId = /^\d+$/.test(adminRaw) ? Number(adminRaw) : null;
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const messenger = createTelegramRestMessenger(botToken);

  try {
    if (verified.isPaid) {
      const outcome = await creditVerifiedCashiOrder({
        db,
        messenger,
        adminId,
        orderId: verified.orderId,
        verifiedAmount: verified.amount,
        source: "webhook",
        notifyUserDirectly: true
      });
      return res.status(200).json({ ok: true, orderId: verified.orderId, outcome: outcome.outcome });
    }

    if (verified.isExpiredOrFailed) {
      const { data: expiredRows } = await db
        .from("gtc_cashi_payments")
        .update({
          status: "expired",
          last_polled_at: new Date().toISOString(),
          last_provider_status: verified.status,
          last_error: null
        })
        .eq("order_id", verified.orderId)
        .eq("status", "pending")
        .select("telegram_id,qr_message_id");

      if (expiredRows?.length) {
        const row = expiredRows[0];
        const userId = Number(row.telegram_id);
        await deleteQrMessageSafely(messenger, userId, row.qr_message_id);
        try {
          await messenger.sendMessage(userId, buildCashiExpiredMessage(verified.orderId), undefined, "HTML");
        } catch { /* best-effort user notice */ }
      }
      return res.status(200).json({ ok: true, orderId: verified.orderId, outcome: "expired" });
    }

    return res.status(200).json({ ok: true, orderId: verified.orderId, outcome: "ignored", status: verified.status });
  } catch (error) {
    console.error("Cashi webhook processing error:", error);
    return res.status(500).json({ ok: false, error: "Internal server error" });
  }
}
