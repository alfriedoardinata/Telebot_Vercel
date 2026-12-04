import type { VercelRequest, VercelResponse } from "@vercel/node";
import { Bot } from "grammy";
import { BOT_TOKEN } from "./_lib/config.js";
import { verifyCashiWebhook } from "./_lib/cashi.js";
import { claimTransactionPaid, confirmTopupAndCredit, supabase } from "./_lib/supabase.js";
import { fulfillPaidOrder } from "./_lib/fulfillment.js";
import { notifyTopupCredited } from "./_lib/topup.js";

// Nonaktifkan bodyParser bawaan agar raw body 100% presisi untuk verifikasi HMAC-SHA256
export const config = {
  api: {
    bodyParser: false,
  },
};

const bot = new Bot(BOT_TOKEN);

async function readRawBody(req: VercelRequest): Promise<string> {
  if (typeof req.body === "string") return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString("utf8");
  if (req.body && typeof req.body === "object" && Object.keys(req.body).length > 0) {
    return JSON.stringify(req.body);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method === "GET") {
    return res.status(200).send("Cashi webhook endpoint is active!");
  }
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const rawBody = await readRawBody(req);
    const sigHeader =
      req.headers["x-cashi-signature"] ||
      req.headers["x-webhook-signature"] ||
      req.headers["x-signature"] ||
      req.headers["signature"];

    const verified = verifyCashiWebhook(rawBody, sigHeader);
    if (!verified.valid) {
      console.warn("Cashi webhook rejected:", verified.reason);
      return res.status(401).json({ ok: false, error: verified.reason });
    }

    if (verified.isTest) {
      return res.status(200).json({ ok: true, test: true });
    }

    if (!verified.isPaid || !verified.orderId) {
      return res.status(200).json({ ok: true, ignored: true, status: verified.status });
    }

    const orderId = verified.orderId;

    // 1. Cek apakah ini transaksi TOPUP SALDO
    const { data: topup } = await supabase
      .from("topups")
      .select("*")
      .eq("invoice", orderId)
      .maybeSingle();

    if (topup) {
      if (topup.status === "PENDING") {
        const result = await confirmTopupAndCredit(Number(topup.id), Number(topup.user_id));
        if (result.credited) {
          const { data: u } = await supabase
            .from("users")
            .select("first_name, username")
            .eq("user_id", topup.user_id)
            .maybeSingle();
          await notifyTopupCredited(bot, topup, result.addedAmount, result.newBalance, {
            firstName: u?.first_name,
            username: u?.username,
          });
        }
      }
      return res.status(200).json({ ok: true, type: "topup", order_id: orderId });
    }

    // 2. Cek apakah ini transaksi BELI PRODUK QRIS LANGSUNG
    const { data: trx } = await supabase
      .from("transactions")
      .select("*, products(*)")
      .eq("invoice", orderId)
      .maybeSingle();

    if (trx) {
      if (trx.status === "MENUNGGU_PEMBAYARAN") {
        const claimed = await claimTransactionPaid(Number(trx.id));
        if (claimed) {
          await fulfillPaidOrder(bot, trx, { autoRefundOnOutOfStock: true });
        }
      }
      return res.status(200).json({ ok: true, type: "order", order_id: orderId });
    }

    return res.status(200).json({ ok: true, matched: false, order_id: orderId });
  } catch (err: any) {
    console.error("Error Cashi webhook:", err);
    return res.status(500).json({ ok: false, error: err?.message || "Internal error" });
  }
}
