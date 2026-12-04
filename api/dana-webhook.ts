import type { VercelRequest, VercelResponse } from "@vercel/node";
import { createHmac, timingSafeEqual } from "node:crypto";
import { db } from "../src/database.js";

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

function parseAmount(text: string): number | null {
  const matches = [...text.matchAll(/Rp\s*([0-9]{1,3}(?:\.[0-9]{3})+|[0-9]+)(?![0-9.,])/gi)]
    .map(m => Number(m[1].replace(/\./g, "")));
  return matches.length === 1 && Number.isSafeInteger(matches[0]) && matches[0] > 0
    ? matches[0] : null;
}

async function sendTelegram(chatId: number, text: string, replyMarkup?: unknown): Promise<void> {
  const token = process.env.BOT_TOKEN;
  if (!token) { console.error("BOT_TOKEN not configured"); return; }
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) })
  });
  if (!response.ok) throw new Error(`Telegram API HTTP ${response.status}`);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  const secret = process.env.MACRODROID_CALLBACK_SECRET;
  const received = req.headers["x-callback-secret"];
  if (!secret || typeof received !== "string" || !safeEqual(received, secret)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const raw = typeof req.body === "string" ? req.body
    : Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
  if (!raw || raw.length > 4000) return res.status(400).json({ error: "Expected text/plain body" });

  const amount = parseAmount(raw);
  const phrase = process.env.DANA_INCOMING_PHRASE?.trim();
  const phraseMatched = !!phrase && raw.toLocaleLowerCase("id-ID")
    .includes(phrase.toLocaleLowerCase("id-ID"));
  if (!phraseMatched || amount === null) {
    return res.status(200).json({ success: true, status: "ignored", phrase_matched: phraseMatched });
  }
  const eventKey = createHmac("sha256", secret).update(raw).digest("hex");

  try {
    // Pencatatan otomatis; notifikasi Android bukan bukti settlement.
    const { data, error } = await db.rpc("gtc_settle_topup", {
      p_event_key: eventKey, p_raw_text: raw,
      p_amount: amount ?? 0, p_verified: false
    });
    if (error) throw error;
    const status = String(data?.status ?? "review");
    // Hanya notifikasi baru dan frasa valid. Hindari notifikasi ganda.
    if (status === "review" && phraseMatched && amount !== null) {
      const { data: matches, error: lookupError } = await db
        .from("gtc_topups")
        .select("id,telegram_id,amount_idr,created_at,expires_at")
        .eq("total_amount", amount)
        .eq("status", "pending")
        .lte("created_at", new Date().toISOString())
        .gte("expires_at", new Date().toISOString())
        .limit(2);
      if (lookupError) throw lookupError;
      if (matches?.length === 1) {
        const invoice = matches[0];
        const adminChatId = process.env.GTC_ADMIN_CHAT_ID;
        if (adminChatId && /^\d+$/.test(adminChatId)) {
          try {
            await sendTelegram(Number(adminChatId),
              `🔔 REVIEW TOP UP GETCONTACT\n\nTelegram ID: ${invoice.telegram_id}\nInvoice ID: ${invoice.id}\nTotal diterima (notifikasi): Rp${amount.toLocaleString("id-ID")}\nSaldo diminta: Rp${Number(invoice.amount_idr).toLocaleString("id-ID")}\n\nPeriksa riwayat resmi DANA Bisnis sebelum menekan Konfirmasi. Notifikasi Android BUKAN bukti pembayaran.` , { inline_keyboard: [[{ text: "✅ Konfirmasi", callback_data: `gtc_ok:${invoice.id}` }, { text: "❌ Tolak", callback_data: `gtc_no:${invoice.id}` }]] });
          } catch (adminError) { console.error("Admin alert failed", adminError); }
        }
        try {
          await sendTelegram(Number(invoice.telegram_id),
            `📩 Notifikasi pembayaran Rp${amount.toLocaleString("id-ID")} diterima.\n\n` +
            `Invoice ditemukan. Pembayaran sedang menunggu verifikasi. ` +
            `Saldo belum ditambahkan.`);
        } catch (notificationError) {
          // Gagal kirim Telegram tidak membatalkan pencatatan notifikasi.
          console.error("Telegram notification failed", notificationError);
        }
      }
    }
    return res.status(200).json({ success: true, status, amount_detected: amount,
      phrase_matched: phraseMatched, requires_review: true });
  } catch (error) {
    console.error("DANA webhook processing failed", error);
    return res.status(500).json({ success: false, error: "Internal server error" });
  }
}
