import { Context, InlineKeyboard } from "grammy";
import { escapeHtml, formatRupiah, formatWib, isAdmin } from "./config.js";
import { supabase } from "./supabase.js";

const MAX_UNPAID_QRIS_WINDOW = 5;
const WINDOW_MINUTES = 15;

/**
 * Memastikan user hanya memiliki maksimal 1 tagihan QRIS aktif (Topup maupun Beli Langsung)
 * dan tidak melakukan spam buat-batal QRIS (maks 5x per 15 menit, kecuali Admin).
 * Mengembalikan `true` jika diizinkan membuat QRIS baru, `false` jika ditahan.
 */
export async function checkQrisCreationAllowed(ctx: Context, userId: number): Promise<boolean> {
  const nowMs = Date.now();

  // 1. Cek Topup PENDING
  const { data: pendingTopups } = await supabase
    .from("topups")
    .select("id, invoice, amount, total_amount, expired_at, payment_id")
    .eq("user_id", userId)
    .eq("status", "PENDING")
    .order("id", { ascending: false });

  if (pendingTopups && pendingTopups.length > 0) {
    for (const tp of pendingTopups) {
      const isExpired = tp.expired_at && new Date(tp.expired_at).getTime() <= nowMs;
      if (isExpired) {
        await supabase
          .from("topups")
          .update({ status: "EXPIRED" })
          .eq("id", tp.id)
          .eq("status", "PENDING");
        continue;
      }

      // Masih ada topup QRIS aktif!
      const kb = new InlineKeyboard()
        .text("🔄 Cek Status Tagihan Ini", `topup_cek_${tp.id}`).primary()
        .row()
        .text("🔴 Batalkan Tagihan Ini", `topup_batal_${tp.id}`).danger();

      await ctx.reply(
        "⚠️ <b>ANDA MASIH MEMILIKI TAGIHAN QRIS AKTIF!</b>\n" +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          `🧾 <b>Jenis:</b> Topup Saldo\n` +
          `🆔 <b>Invoice:</b> <code>${escapeHtml(tp.invoice)}</code>\n` +
          `💵 <b>Total Bayar:</b> <code>${formatRupiah(Number(tp.total_amount || tp.amount))}</code>\n` +
          `⏳ <b>Berlaku Hingga:</b> ${formatWib(tp.expired_at)}\n` +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          "Selesaikan pembayaran atau batalkan tagihan aktif terlebih dahulu sebelum membuat QRIS baru.",
        { parse_mode: "HTML", reply_markup: kb }
      );
      return false;
    }
  }

  // 2. Cek Transaksi Beli QRIS Langsung yang masih MENUNGGU_PEMBAYARAN
  const { data: pendingOrders } = await supabase
    .from("transactions")
    .select("id, invoice, quantity, amount, total_amount, expired_at, payment_id, products(name)")
    .eq("user_id", userId)
    .eq("status", "MENUNGGU_PEMBAYARAN")
    .not("payment_id", "is", null)
    .order("id", { ascending: false });

  if (pendingOrders && pendingOrders.length > 0) {
    for (const trx of pendingOrders as any[]) {
      const isExpired = trx.expired_at && new Date(trx.expired_at).getTime() <= nowMs;
      if (isExpired) {
        await supabase
          .from("transactions")
          .update({ status: "EXPIRED" })
          .eq("id", trx.id)
          .eq("status", "MENUNGGU_PEMBAYARAN");
        continue;
      }

      // Masih ada transaksi beli QRIS aktif!
      const productName = trx.products?.name || "Produk";
      const qty = Number(trx.quantity || 1);
      const kb = new InlineKeyboard()
        .text("🔄 Cek Status Tagihan Ini", `cek_bayar_${trx.id}`).primary()
        .row()
        .text("🔴 Batalkan Tagihan Ini", `batal_${trx.id}`).danger();

      await ctx.reply(
        "⚠️ <b>ANDA MASIH MEMILIKI TAGIHAN QRIS AKTIF!</b>\n" +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          `🛍️ <b>Pesanan:</b> ${escapeHtml(productName)} × ${qty}\n` +
          `🆔 <b>Invoice:</b> <code>#TRX-${trx.id}</code>\n` +
          `💵 <b>Total Bayar:</b> <code>${formatRupiah(Number(trx.total_amount || trx.amount))}</code>\n` +
          `⏳ <b>Berlaku Hingga:</b> ${formatWib(trx.expired_at)}\n` +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          "Selesaikan pembayaran atau batalkan tagihan aktif terlebih dahulu sebelum membuat QRIS baru.",
        { parse_mode: "HTML", reply_markup: kb }
      );
      return false;
    }
  }

  // 3. Anti-Spam Limit: Maks 5 tagihan QRIS belum lunas per 15 menit (bebas untuk Admin)
  if (!isAdmin(userId)) {
    const windowStartIso = new Date(nowMs - WINDOW_MINUTES * 60 * 1000).toISOString();

    const [topupCountRes, trxCountRes] = await Promise.all([
      supabase
        .from("topups")
        .select("*", { count: "exact", head: true })
        .eq("user_id", userId)
        .not("payment_id", "is", null)
        .in("status", ["PENDING", "CANCELLED", "EXPIRED"])
        .gte("created_at", windowStartIso),
      supabase
        .from("transactions")
        .select("*", { count: "exact", head: true })
        .eq("user_id", userId)
        .not("payment_id", "is", null)
        .in("status", ["MENUNGGU_PEMBAYARAN", "BATAL", "EXPIRED"])
        .gte("created_at", windowStartIso),
    ]);

    const totalUnpaid = (topupCountRes.count || 0) + (trxCountRes.count || 0);
    if (totalUnpaid >= MAX_UNPAID_QRIS_WINDOW) {
      await ctx.reply(
        "⏳ <b>BATAS PERMINTAAN QRIS TERCAPAI</b>\n" +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          `Anda telah membuat <b>${totalUnpaid} tagihan QRIS</b> yang belum diselesaikan dalam ${WINDOW_MINUTES} menit terakhir.\n\n` +
          "Silakan tunggu beberapa menit lagi sebelum membuat QRIS baru, atau gunakan pembayaran <b>💰 Saldo</b>.",
        { parse_mode: "HTML" }
      );
      return false;
    }
  }

  return true;
}
