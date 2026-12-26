import { Bot, InlineKeyboard, InputFile } from "grammy";
import { ADMIN_ID, escapeHtml, formatRupiah } from "./config.js";
import { buildBuyerAccountSummaryHtml } from "./cookieFormat.js";
import {
  adminAddUserBalance,
  getUserBalance,
  releaseDiscountVoucher,
  releaseDiscountVoucherByTrx,
  supabase,
  syncProductStock,
} from "./supabase.js";

export interface FulfillmentResult {
  delivered: boolean;
  refunded: boolean;
  newBalance?: number;
  remainingStock?: number;
}

export async function fulfillPaidOrder(
  bot: Bot,
  trx: any,
  options: { autoRefundOnOutOfStock?: boolean } = {}
): Promise<FulfillmentResult> {
  const autoRefund = options.autoRefundOnOutOfStock !== false;
  const product = trx.products;
  const quantity = Math.max(
    1,
    Number(trx.quantity || (product?.price ? Math.floor(Number(trx.amount) / Number(product.price)) : 1) || 1)
  );
  const deliveryType =
    product?.delivery_type === "MANUAL" || Number(trx.product_id) === 1 ? "MANUAL" : "AUTO_TXT";
  const paymentLabel =
    trx.payment_method === "SALDO"
      ? "Saldo Bot"
      : trx.payment_method === "QRIS_DANA"
        ? "QRIS DANA"
        : "QRIS";

  const voucherDiscountLine =
    trx.voucher_code && Number(trx.discount_amount || 0) > 0
      ? `🎟️ <b>Voucher Diskon:</b> <code>${escapeHtml(String(trx.voucher_code))}</code> (-${formatRupiah(Number(trx.discount_amount))})\n`
      : "";

  const handleAutoRefund = async (reason: string): Promise<FulfillmentResult> => {
    const refundAmount = Number(trx.amount || 0);
    const invoice = `REFUND-TRX-${trx.id}-${Date.now()}`;
    const newBalance =
      refundAmount > 0
        ? await adminAddUserBalance(
            Number(trx.user_id),
            refundAmount,
            "AUTO_REFUND",
            `Auto-refund #TRX-${trx.id} (${product?.name || "Produk"}): ${reason}`,
            invoice
          )
        : await getUserBalance(Number(trx.user_id));

    if (trx.voucher_code) {
      await releaseDiscountVoucher(String(trx.voucher_code), Number(trx.user_id), true);
    } else {
      await releaseDiscountVoucherByTrx(Number(trx.id));
    }

    await supabase.from("transactions").update({ status: "REFUND_SALDO" }).eq("id", trx.id);

    const kb = new InlineKeyboard()
      .text("🛍️ Buka Katalog", "menu_katalog").primary()
      .row()
      .text("🎫 Buat Tiket Bantuan", "support_new");

    const voucherRestoreText = trx.voucher_code
      ? `\n🎟️ Kuota kode diskon <code>${escapeHtml(String(trx.voucher_code))}</code> telah dikembalikan dan masih bisa Anda gunakan lagi.`
      : "";

    try {
      await bot.api.sendMessage(
        trx.user_id,
        "⚠️ <b>STOK PRODUK BARU SAJA HABIS — DANA OTOMATIS DIKEMBALIKAN</b>\n" +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          `Pembayaran untuk <b>#TRX-${trx.id}</b> (${escapeHtml(product?.name || "Produk")} × ${quantity}) telah diterima, namun stok sedang tidak mencukupi.\n\n` +
          (refundAmount > 0
            ? `✅ Dana sebesar <b>${formatRupiah(refundAmount)}</b> telah <b>otomatis dikembalikan ke Saldo Bot Anda</b>.\n`
            : "") +
          `💰 <b>Saldo Anda Sekarang:</b> <code>${formatRupiah(newBalance)}</code>` +
          voucherRestoreText,
        { parse_mode: "HTML", reply_markup: kb }
      );
    } catch {}

    try {
      await bot.api.sendMessage(
        ADMIN_ID,
        "⚠️ <b>AUTO-REFUND KE SALDO USER</b>\n\n" +
          `🆔 <b>Transaksi:</b> #TRX-${trx.id}\n` +
          `👤 <b>User:</b> ${escapeHtml(trx.user_name || "User")} (<code>${trx.user_id}</code>)\n` +
          `📦 <b>Produk:</b> ${escapeHtml(product?.name || "-")} × ${quantity}\n` +
          `💵 <b>Dikembalikan ke Saldo:</b> ${formatRupiah(refundAmount)}\n` +
          `📌 <b>Alasan:</b> ${escapeHtml(reason)}`,
        { parse_mode: "HTML" }
      );
    } catch {}

    return { delivered: false, refunded: true, newBalance };
  };

  if (deliveryType === "AUTO_TXT") {
    const { data: candidateItems } = await supabase
      .from("product_stocks")
      .select("id, account_data")
      .eq("product_id", trx.product_id)
      .eq("is_used", false)
      .order("id", { ascending: true })
      .limit(quantity);

    if (!candidateItems || candidateItems.length < quantity) {
      if (autoRefund) {
        return handleAutoRefund(`Stok tersedia (${candidateItems?.length || 0}) kurang dari jumlah beli (${quantity})`);
      }
      const kb = new InlineKeyboard().text("🎫 Buat Tiket Bantuan", "support_new").primary();
      await bot.api.sendMessage(
        trx.user_id,
        `🎉 <b>PEMBAYARAN DITERIMA!</b>\nPesanan <b>#TRX-${trx.id}</b> telah lunas, namun stok otomatis sedang habis. Silakan buat tiket bantuan agar Admin segera memprosesnya.`,
        { parse_mode: "HTML", reply_markup: kb }
      );
      return { delivered: false, refunded: false };
    }

    const candidateIds = candidateItems.map((i: any) => i.id);
    const { data: claimedItems } = await supabase
      .from("product_stocks")
      .update({ is_used: true })
      .in("id", candidateIds)
      .eq("is_used", false)
      .select("id, account_data");

    if (!claimedItems || claimedItems.length < quantity) {
      // Rollback partial claim if race condition happened
      if (claimedItems && claimedItems.length > 0) {
        await supabase
          .from("product_stocks")
          .update({ is_used: false })
          .in(
            "id",
            claimedItems.map((i: any) => i.id)
          );
      }
      if (autoRefund) {
        return handleAutoRefund("Stok terambil oleh transaksi bersamaan");
      }
      return { delivered: false, refunded: false };
    }

    const remainingStock = await syncProductStock(Number(trx.product_id));

    if (remainingStock <= 3) {
      try {
        await bot.api.sendMessage(
          ADMIN_ID,
          "⚠️ <b>PERINGATAN STOK MENIPIS!</b>\n\n" +
            `Stok untuk <b>${escapeHtml(product.name)}</b> tersisa <b>${remainingStock} item</b>.`,
          { parse_mode: "HTML" }
        );
      } catch {}
    }

    const claimedLineList = claimedItems.map((item: any) => String(item.account_data).trim());
    const isiTeksFile = claimedLineList.join("\n");
    const fileBuffer = Buffer.from(isiTeksFile, "utf-8");
    const namaFile = String(product.name || "produk").replace(/[^a-zA-Z0-9_-]+/g, "_");
    const buyerAccountSummary = buildBuyerAccountSummaryHtml(claimedLineList, 5);

    const pesanPengiriman =
      "🎉 <b>PESANAN BERHASIL & LUNAS!</b>\n" +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `🆔 <b>Invoice:</b> #TRX-${trx.id}\n` +
      `📦 <b>Produk:</b> ${escapeHtml(product.name)} (${claimedItems.length} item)\n` +
      voucherDiscountLine +
      `💳 <b>Metode:</b> ${paymentLabel}\n` +
      `💵 <b>Total:</b> ${formatRupiah(Number(trx.total_amount || trx.amount))}\n` +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      buyerAccountSummary +
      "✅ Berkas pesanan Anda terlampir di file <b>.txt</b> di atas. Terima kasih telah berbelanja!";

    const afterOrderKb = new InlineKeyboard()
      .text("🛍️ Beli Lagi", "menu_katalog").primary()
      .text("🛡️ Claim Garansi", `claim_trx_${trx.id}`).primary()
      .row()
      .text("🏠 Menu Utama", "menu_start");

    void bot.api.sendChatAction(trx.user_id, "upload_document").catch(() => {});
    await bot.api.sendDocument(trx.user_id, new InputFile(fileBuffer, `${namaFile}_TRX${trx.id}.txt`), {
      caption: pesanPengiriman,
      parse_mode: "HTML",
      reply_markup: afterOrderKb,
    });

    try {
      await bot.api.sendMessage(
        ADMIN_ID,
        `💰 <b>TRANSAKSI LUNAS (${paymentLabel.toUpperCase()})!</b>\n\n` +
          `🆔 <b>ID:</b> #TRX-${trx.id}\n` +
          `👤 <b>Pembeli:</b> ${escapeHtml(trx.user_name || "User")} (@${trx.username || "-"} | <code>${trx.user_id}</code>)\n` +
          `📦 <b>Produk:</b> ${escapeHtml(product.name)} × ${claimedItems.length}\n` +
          voucherDiscountLine +
          `💵 <b>Nominal:</b> ${formatRupiah(Number(trx.amount))}\n` +
          `📊 <b>Sisa Stok:</b> ${remainingStock} item` +
          (buyerAccountSummary ? `\n\n${buyerAccountSummary.trimEnd()}` : ""),
        { parse_mode: "HTML" }
      );
    } catch {}

    return { delivered: true, refunded: false, remainingStock };
  }

  // ==================== MANUAL DELIVERY (mis. Slot Tumbal) ====================
  const { data: freshProduct } = await supabase
    .from("products")
    .select("stock")
    .eq("id", trx.product_id)
    .single();
  const currentStock = Number(freshProduct?.stock ?? product?.stock ?? 0);

  if (currentStock < quantity) {
    if (autoRefund) {
      return handleAutoRefund(`Stok manual tersisa (${currentStock}) kurang dari jumlah beli (${quantity})`);
    }
    return { delivered: false, refunded: false };
  }

  const remainingStock = Math.max(0, currentStock - quantity);
  await supabase.from("products").update({ stock: remainingStock }).eq("id", trx.product_id);

  if (remainingStock <= 3) {
    try {
      await bot.api.sendMessage(
        ADMIN_ID,
        "⚠️ <b>PERINGATAN STOK MENIPIS!</b>\n\n" +
          `Stok untuk <b>${escapeHtml(product.name)}</b> tersisa <b>${remainingStock} item</b>.`,
        { parse_mode: "HTML" }
      );
    } catch {}
  }

  const claimKb = new InlineKeyboard()
    .text("🎫 Buka Tiket Klaim Pesanan", "support_new").primary()
    .row()
    .text("🏠 Menu Utama", "menu_start");

  await bot.api.sendMessage(
    trx.user_id,
    "🎉 <b>PESANAN BERHASIL & LUNAS!</b>\n" +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `🆔 <b>Invoice:</b> #TRX-${trx.id}\n` +
      `📦 <b>Produk:</b> ${escapeHtml(product.name)} (${quantity} item)\n` +
      voucherDiscountLine +
      `💳 <b>Metode:</b> ${paymentLabel}\n` +
      `💵 <b>Total:</b> ${formatRupiah(Number(trx.total_amount || trx.amount))}\n` +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `Silakan tekan tombol <b>🎫 Buka Tiket Klaim Pesanan</b> di bawah dengan menyertakan <b>#TRX-${trx.id}</b> agar Admin segera memproses pesanan Anda.`,
    { parse_mode: "HTML", reply_markup: claimKb }
  );

  try {
    await bot.api.sendMessage(
      ADMIN_ID,
      `💰 <b>TRANSAKSI MANUAL LUNAS (${paymentLabel.toUpperCase()})!</b>\n\n` +
        `🆔 <b>ID:</b> #TRX-${trx.id}\n` +
        `👤 <b>Pembeli:</b> ${escapeHtml(trx.user_name || "User")} (@${trx.username || "-"} | <code>${trx.user_id}</code>)\n` +
        `📦 <b>Produk:</b> ${escapeHtml(product.name)} × ${quantity}\n` +
        voucherDiscountLine +
        `💵 <b>Nominal:</b> ${formatRupiah(Number(trx.amount))}\n` +
        `📊 <b>Sisa Stok:</b> ${remainingStock} item\n\n` +
        "⚠️ <i>Produk tipe MANUAL — harap proses klaim pembeli.</i>",
      { parse_mode: "HTML" }
    );
  } catch {}

  return { delivered: true, refunded: false, remainingStock };
}
