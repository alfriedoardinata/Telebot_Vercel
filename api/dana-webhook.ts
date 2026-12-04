import type { VercelRequest, VercelResponse } from "@vercel/node";
import { Bot } from "grammy";
import { BOT_TOKEN } from "./_lib/config.js";
import { claimTransactionPaid, supabase } from "./_lib/supabase.js";
import { fulfillPaidOrder } from "./_lib/fulfillment.js";

const bot = new Bot(BOT_TOKEN);

// ==================== HANDLER WEBHOOK DANA (LEGACY COMPATIBLE) ====================
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    let rawData = "";
    if (typeof req.body === "object") {
      rawData = JSON.stringify(req.body);
    } else {
      rawData = String(req.body || "");
    }

    console.log("NOTIFIKASI DARI HP DITERIMA:", rawData);

    const { data: pendingTrxList } = await supabase
      .from("transactions")
      .select("*, products(*)")
      .eq("status", "MENUNGGU_PEMBAYARAN")
      .is("payment_id", null);

    if (!pendingTrxList || pendingTrxList.length === 0) {
      console.log("Tidak ada transaksi DANA pending.");
      return res.status(200).json({ status: "no_pending_transactions" });
    }

    let matchedTrx = null;
    for (const trx of pendingTrxList) {
      const amountStr = String(trx.amount);
      const dotFormatted = Number(trx.amount).toLocaleString("id-ID");

      if (rawData.includes(amountStr) || rawData.includes(dotFormatted)) {
        matchedTrx = trx;
        break;
      }
    }

    if (matchedTrx) {
      console.log("Transaksi cocok: ID", matchedTrx.id, "dengan total Rp", matchedTrx.amount);
      const claimed = await claimTransactionPaid(Number(matchedTrx.id));
      if (claimed) {
        await fulfillPaidOrder(bot, matchedTrx, { autoRefundOnOutOfStock: true });
      }
      return res.status(200).json({ status: "success", trx_id: matchedTrx.id });
    }

    console.log("Nominal tidak ada yang cocok.");
    return res.status(200).json({ status: "amount_not_matched", raw: rawData });
  } catch (error: any) {
    console.error("Error handler DANA:", error);
    return res.status(200).json({ error: error.message });
  }
}
