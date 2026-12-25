import crypto from "node:crypto";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { Bot, Context, InlineKeyboard, InputFile } from "grammy";
import {
  ADMIN_ID,
  BOT_TOKEN,
  escapeHtml,
  formatRupiah,
  formatWib,
  isAdmin,
  MAX_QRIS_AMOUNT,
  MIN_QRIS_AMOUNT,
  QRIS_EXPIRE_MINUTES,
  WEBHOOK_SECRET,
} from "./_lib/config.js";
import {
  calculateOrderPricing,
  calculatePercentDiscount,
  claimTransactionPaid,
  clearUserState,
  deductUserBalance,
  DiscountVoucherSummary,
  ensureUser,
  finalizeDiscountVoucherByTrx,
  getActiveProducts,
  getMaintenanceMode,
  getProductById,
  getUserActiveDiscountVouchers,
  getUserState,
  linkDiscountVoucherToTransaction,
  previewDiscountVoucherForUser,
  releaseDiscountVoucher,
  releaseDiscountVoucherByTrx,
  setUserState,
  supabase,
  useOrReserveDiscountVoucher,
} from "./_lib/supabase.js";
import { checkCashiStatus, createCashiPayment } from "./_lib/cashi.js";
import { checkQrisCreationAllowed } from "./_lib/qrisGuard.js";
import { fulfillPaidOrder } from "./_lib/fulfillment.js";
import {
  ADMIN_MENU_COMMANDS,
  buildAdminContactKeyboard,
  buildAdminContactText,
  buildMainMenuInline,
  buildMainMenuText,
  buildPanduanText,
  USER_MENU_COMMANDS,
} from "./_lib/ui.js";
import { handleTopupCustomInput, registerTopupHandlers } from "./_lib/topup.js";
import { handleAdminStateInput, registerAdminHandlers } from "./_lib/admin.js";
import {
  handleAdminClaimInput,
  handleBuyerClaimInput,
  registerWarrantyHandlers,
} from "./_lib/warranty.js";
import {
  formatDiscountLabel,
  handleVoucherStateInput,
  registerVoucherHandlers,
} from "./_lib/voucher.js";
import {
  handleAdminSupportInput,
  handleBuyerSupportInput,
  registerSupportHandlers,
} from "./_lib/support.js";

const bot = new Bot(BOT_TOKEN);

bot.catch(async (err) => {
  console.error("Grammy unhandled error:", err.error);
  try {
    if (err.ctx.from && isAdmin(err.ctx.from.id)) {
      const msg = err.error instanceof Error ? err.error.message : String(err.error);
      await err.ctx.reply(`❌ <b>Terjadi error:</b> <code>${escapeHtml(msg)}</code>`, {
        parse_mode: "HTML",
      });
    }
  } catch {}
});

// ==================== MIDDLEWARE: MODE MAINTENANCE (ADMIN BEBAS AKSES) ====================
bot.use(async (ctx, next) => {
  if (ctx.from && !isAdmin(ctx.from.id)) {
    const maintenanceOn = await getMaintenanceMode();
    if (maintenanceOn) {
      if (ctx.callbackQuery) {
        try {
          await ctx.answerCallbackQuery({
            text: "🔧 Toko sedang maintenance sebentar, coba lagi nanti ya!",
            show_alert: true,
          });
        } catch {}
        return;
      }
      await ctx.reply(
        "🚧 <b>TOKO SEDANG MAINTENANCE SEBENTAR</b>\n" +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          "Kami sedang melakukan pembaruan stok / perawatan sistem agar layanan makin cepat & lancar.\n\n" +
          "Silakan kembali beberapa menit lagi. Terima kasih atas pengertiannya!",
        { parse_mode: "HTML" }
      );
      return;
    }
  }
  return next();
});

// ==================== HELPER VIEWS ====================
async function showMainMenu(ctx: Context, edit = false): Promise<void> {
  if (!ctx.from) return;
  const user = await ensureUser(ctx.from);
  const admin = isAdmin(ctx.from.id);
  const text = buildMainMenuText(user.first_name || "Kak", user.balance);

  if (edit) {
    try {
      await ctx.editMessageText(text, {
        parse_mode: "HTML",
        reply_markup: buildMainMenuInline(admin),
      });
      return;
    } catch {}
  }

  await ctx.reply(text, {
    parse_mode: "HTML",
    reply_markup: buildMainMenuInline(admin),
  });
}

async function showKatalog(ctx: Context, edit = false): Promise<void> {
  const products = await getActiveProducts();
  const keyboard = new InlineKeyboard();

  if (products.length > 0) {
    for (const p of products) {
      if (p.stock > 0) {
        keyboard
          .text(`🟢 ${p.name} - ${formatRupiah(p.price)} (Stok: ${p.stock})`, `detail_${p.id}`)
          .primary()
          .row();
      } else {
        keyboard.text(`🔴 ${p.name} - ${formatRupiah(p.price)} [HABIS]`, `stok_habis_${p.id}`).row();
      }
    }
  }

  keyboard
    .text("💰 Topup Saldo", "menu_topup").primary()
    .text("🔙 Kembali ke Menu", "menu_start");

  const teksKatalog =
    "🛍️ <b>KATALOG PRODUK TERSEDIA</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    (products.length > 0
      ? "Pilih produk yang ingin Anda beli dari daftar di bawah.\nStok diperbarui secara <i>real-time</i> oleh sistem."
      : "Saat ini belum ada produk yang tersedia. Silakan cek kembali nanti.") +
    "\n━━━━━━━━━━━━━━━━━━━━━━";

  if (edit) {
    try {
      await ctx.editMessageText(teksKatalog, { reply_markup: keyboard, parse_mode: "HTML" });
      return;
    } catch {}
  }
  await ctx.reply(teksKatalog, { reply_markup: keyboard, parse_mode: "HTML" });
}

async function showProfil(ctx: Context, edit = false): Promise<void> {
  if (!ctx.from) return;
  const [user, orderCountRes, activeDiscounts] = await Promise.all([
    ensureUser(ctx.from),
    supabase
      .from("transactions")
      .select("*", { count: "exact", head: true })
      .eq("user_id", ctx.from.id)
      .eq("status", "SELESAI"),
    getUserActiveDiscountVouchers(ctx.from.id),
  ]);
  const totalOrder = orderCountRes.count;

  const voucherLine =
    activeDiscounts.length > 0
      ? `🎟️ <b>Voucher Diskon Aktif:</b> ${activeDiscounts
          .slice(0, 3)
          .map((v) => `<code>${escapeHtml(v.code)}</code> (${v.discountPercent}%)`)
          .join(", ")}\n`
      : "";

  const text =
    "👤 <b>PROFIL & SALDO ANDA</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `📛 <b>Nama:</b> ${escapeHtml(user.first_name || "User")}\n` +
    `🔗 <b>Username:</b> ${user.username ? `@${escapeHtml(user.username)}` : "-"}\n` +
    `🆔 <b>ID Telegram:</b> <code>${user.user_id}</code> <i>(Ketuk untuk menyalin)</i>\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `💰 <b>Saldo Saat Ini:</b> <code>${formatRupiah(user.balance)}</code>\n` +
    voucherLine +
    `🛍️ <b>Total Pesanan Sukses:</b> ${totalOrder || 0} transaksi\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    "💡 <i>Jika ada kendala, salin ID Telegram di atas lalu kirim ke Admin.</i>";

  const kb = new InlineKeyboard()
    .text("💰 Topup Saldo", "menu_topup").primary()
    .text("🛍️ Beli Produk", "menu_katalog").primary()
    .row()
    .text("📜 Riwayat", "menu_riwayat")
    .text("🔙 Menu Utama", "menu_start");

  if (edit) {
    try {
      await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb });
      return;
    } catch {}
  }
  await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
}

async function showRiwayatPesanan(ctx: Context, edit = false): Promise<void> {
  if (!ctx.from) return;
  const { data: listTrx } = await supabase
    .from("transactions")
    .select("*, products(name)")
    .eq("user_id", ctx.from.id)
    .order("id", { ascending: false })
    .limit(5);

  const kb = new InlineKeyboard()
    .text("🛍️ Pesanan (Aktif)", "menu_riwayat").primary()
    .text("💰 Riwayat Topup", "menu_riwayat_topup")
    .row()
    .text("🛡️ Claim Garansi", "menu_garansi").primary()
    .text("🔙 Kembali ke Menu", "menu_start");

  let teks: string;
  if (!listTrx || listTrx.length === 0) {
    teks =
      "📜 <b>RIWAYAT PESANAN</b>\n" +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      "Anda belum memiliki riwayat pembelian.";
  } else {
    teks = "📜 <b>5 RIWAYAT PESANAN TERAKHIR</b>\n━━━━━━━━━━━━━━━━━━━━━━\n";
    for (const t of listTrx) {
      const icon =
        t.status === "SELESAI"
          ? "✅"
          : t.status === "REFUND_SALDO"
            ? "↩️"
            : t.status === "BATAL" || t.status === "EXPIRED"
              ? "❌"
              : "⏳";
      const qty = Number(t.quantity || 1);
      const method = t.payment_method === "SALDO" ? "Saldo" : "QRIS";
      teks += `${icon} <b>#TRX-${t.id}</b> | ${escapeHtml(t.products?.name || "Produk")} × ${qty}\n`;
      teks += `💵 ${formatRupiah(Number(t.amount))} (${method}) • <i>${escapeHtml(t.status)}</i>\n\n`;
    }
    teks += "━━━━━━━━━━━━━━━━━━━━━━";
  }

  if (edit) {
    try {
      await ctx.editMessageText(teks, { parse_mode: "HTML", reply_markup: kb });
      return;
    } catch {}
  }
  await ctx.reply(teks, { parse_mode: "HTML", reply_markup: kb });
}

async function showRiwayatTopup(ctx: Context, edit = false): Promise<void> {
  if (!ctx.from) return;
  const { data: listTopup } = await supabase
    .from("topups")
    .select("*")
    .eq("user_id", ctx.from.id)
    .order("id", { ascending: false })
    .limit(5);

  const kb = new InlineKeyboard()
    .text("🛍️ Riwayat Pesanan", "menu_riwayat")
    .text("💰 Topup (Aktif)", "menu_riwayat_topup").primary()
    .row()
    .text("💰 Topup Saldo", "menu_topup").primary()
    .text("🔙 Menu Utama", "menu_start");

  let teks: string;
  if (!listTopup || listTopup.length === 0) {
    teks =
      "💰 <b>RIWAYAT TOPUP SALDO</b>\n" +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      "Anda belum memiliki riwayat topup saldo.";
  } else {
    teks = "💰 <b>5 RIWAYAT TOPUP TERAKHIR</b>\n━━━━━━━━━━━━━━━━━━━━━━\n";
    for (const tp of listTopup) {
      const icon =
        tp.status === "PAID"
          ? "✅"
          : tp.status === "DEDUCTED"
            ? "➖"
            : tp.status === "PENDING"
              ? "⏳"
              : "❌";
      const src =
        tp.source === "ADMIN_MANUAL"
          ? "Tambah Admin"
          : tp.source === "ADMIN_DEDUCT"
            ? "Koreksi Admin"
            : tp.source === "VOUCHER"
              ? "Voucher Promo"
              : tp.source === "AUTO_REFUND"
                ? "Auto-Refund"
                : "QRIS";
      teks += `${icon} <code>${escapeHtml(tp.invoice)}</code>\n`;
      teks += `💵 ${formatRupiah(Number(tp.amount))} • ${src} • <i>${escapeHtml(tp.status)}</i>\n\n`;
    }
    teks += "━━━━━━━━━━━━━━━━━━━━━━";
  }

  if (edit) {
    try {
      await ctx.editMessageText(teks, { parse_mode: "HTML", reply_markup: kb });
      return;
    } catch {}
  }
  await ctx.reply(teks, { parse_mode: "HTML", reply_markup: kb });
}

async function showCheckoutPaymentOptions(
  ctx: Context,
  productId: number,
  quantity: number,
  edit = true,
  options?: { voucherCode?: string | null }
): Promise<void> {
  if (!ctx.from) return;
  const [product, user] = await Promise.all([getProductById(productId), ensureUser(ctx.from)]);
  if (!product || !product.is_active || product.stock < quantity) {
    await ctx.reply("⚠️ Stok produk tidak mencukupi atau produk sudah tidak tersedia.");
    return;
  }

  const pricing = calculateOrderPricing(product, quantity);
  const subtotal = pricing.subtotal;

  // Tentukan voucher diskon persenan yang terpasang (manual atau otomatis dari dompet /voucher)
  let appliedVoucher: DiscountVoucherSummary | null = null;
  let uneligibleHint = "";
  if (options?.voucherCode === null) {
    appliedVoucher = null;
  } else if (typeof options?.voucherCode === "string" && options.voucherCode.trim()) {
    const check = await previewDiscountVoucherForUser(options.voucherCode, ctx.from.id, subtotal);
    if (check.ok && check.voucher) {
      appliedVoucher = check.voucher;
    }
  } else {
    const claimedList = await getUserActiveDiscountVouchers(ctx.from.id);
    if (claimedList.length > 0) {
      let best: DiscountVoucherSummary | null = null;
      let bestDiscount = -1;
      let nearestIneligible: DiscountVoucherSummary | null = null;
      let smallestGap = Number.MAX_SAFE_INTEGER;

      for (const v of claimedList) {
        if (v.minPurchase && subtotal < v.minPurchase) {
          const gap = v.minPurchase - subtotal;
          if (gap < smallestGap) {
            smallestGap = gap;
            nearestIneligible = v;
          }
          continue;
        }
        const calc = calculatePercentDiscount(subtotal, v.discountPercent, v.maxDiscount);
        if (calc.discountAmount > bestDiscount) {
          bestDiscount = calc.discountAmount;
          best = v;
        }
      }
      appliedVoucher = best;
      if (!appliedVoucher && nearestIneligible && nearestIneligible.minPurchase) {
        uneligibleHint =
          `💡 <i>Anda punya voucher <code>${escapeHtml(nearestIneligible.code)}</code> (${escapeHtml(formatDiscountLabel(nearestIneligible.discountPercent, nearestIneligible.maxDiscount, nearestIneligible.minPurchase))}) — tambah belanja ${formatRupiah(nearestIneligible.minPurchase - subtotal)} lagi agar otomatis aktif!</i>\n`;
      }
    }
  }

  const discountCalc = appliedVoucher
    ? calculatePercentDiscount(subtotal, appliedVoucher.discountPercent, appliedVoucher.maxDiscount)
    : { discountAmount: 0, finalTotal: subtotal };
  const discountAmount = discountCalc.discountAmount;
  const finalTotal = discountCalc.finalTotal;

  const vSuffix = appliedVoucher ? `_${appliedVoucher.code}` : "";
  const saldoCukup = user.balance >= finalTotal;
  const qrisValid = finalTotal >= MIN_QRIS_AMOUNT && finalTotal <= MAX_QRIS_AMOUNT;

  const kb = new InlineKeyboard();
  if (finalTotal === 0) {
    kb.text("🎁 Klaim Gratis (Rp 0)", `pay_saldo_${product.id}_${quantity}${vSuffix}`)
      .success()
      .row();
  } else if (saldoCukup) {
    kb.text(`💰 Bayar Pakai Saldo (${formatRupiah(finalTotal)})`, `pay_saldo_${product.id}_${quantity}${vSuffix}`)
      .success()
      .row();
  } else {
    kb.text("💰 Topup Saldo Sekarang", "menu_topup").primary().row();
  }

  if (qrisValid) {
    kb.text(`📱 Bayar QRIS (${formatRupiah(finalTotal)})`, `pay_qris_${product.id}_${quantity}${vSuffix}`)
      .primary()
      .row();
  }

  if (appliedVoucher) {
    kb.text("🎟️ Ganti Kode Diskon", `co_vch_${product.id}_${quantity}`)
      .text("❌ Lepas Voucher", `co_novch_${product.id}_${quantity}`)
      .row();
  } else {
    kb.text("🎟️ Pakai Kode Diskon", `co_vch_${product.id}_${quantity}`).row();
  }

  kb.text("🔙 Kembali ke Produk", `detail_${product.id}`);

  const discountBlock =
    appliedVoucher && discountAmount > 0
      ? `💰 <b>Subtotal:</b> ${formatRupiah(subtotal)}\n` +
        `🎟️ <b>Voucher Diskon:</b> <code>${escapeHtml(appliedVoucher.code)}</code> <i>(${escapeHtml(formatDiscountLabel(appliedVoucher.discountPercent, appliedVoucher.maxDiscount, appliedVoucher.minPurchase))})</i>\n` +
        `➖ <b>Potongan Diskon:</b> -${formatRupiah(discountAmount)}\n`
      : uneligibleHint;

  const teks =
    "🛒 <b>KONFIRMASI & METODE PEMBAYARAN</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `📦 <b>Produk:</b> ${escapeHtml(product.name)}\n` +
    `🔢 <b>Jumlah:</b> ${quantity} item\n` +
    `💵 <b>Harga Satuan:</b> ${formatRupiah(pricing.unitPrice)}` +
    (pricing.isWholesale ? " 🔥 <i>(Harga Grosir!)</i>" : "") +
    "\n" +
    (pricing.savedAmount > 0 ? `🎉 <b>Hemat Grosir:</b> ${formatRupiah(pricing.savedAmount)}\n` : "") +
    discountBlock +
    `🧾 <b>Total Bayar:</b> <b>${formatRupiah(finalTotal)}</b>\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `💳 <b>Saldo Anda:</b> <code>${formatRupiah(user.balance)}</code> ` +
    (saldoCukup
      ? "✅ <i>(Cukup untuk bayar instan)</i>"
      : `⚠️ <i>(Kurang ${formatRupiah(finalTotal - user.balance)})</i>`) +
    "\n━━━━━━━━━━━━━━━━━━━━━━\n" +
    (!qrisValid && finalTotal > 0
      ? `ℹ️ <i>Pembayaran QRIS langsung mendukung nominal ${formatRupiah(MIN_QRIS_AMOUNT)} – ${formatRupiah(MAX_QRIS_AMOUNT)}. Gunakan saldo untuk nominal ini.</i>\n\n`
      : "") +
    "Pilih metode pembayaran di bawah:";

  if (edit) {
    try {
      await ctx.editMessageText(teks, { parse_mode: "HTML", reply_markup: kb });
      return;
    } catch {}
  }
  await ctx.reply(teks, { parse_mode: "HTML", reply_markup: kb });
}

// ==================== 1. COMMANDS MENU BIRU GARIS 3 (≡ Menu) ====================
bot.command("start", async (ctx) => {
  if (!ctx.from) return;
  const [, user] = await Promise.all([clearUserState(ctx.from.id), ensureUser(ctx.from)]);
  const admin = isAdmin(ctx.from.id);

  // Tampilkan Dashboard bersih + tombol inline berwarna
  await ctx.reply(buildMainMenuText(user.first_name || "Kak", user.balance), {
    parse_mode: "HTML",
    reply_markup: buildMainMenuInline(admin),
  });
});

bot.command("syncmenu", async (ctx) => {
  if (!ctx.from || !isAdmin(ctx.from.id)) return;
  await setupTelegramMenuButton();
  await ctx.reply("✅ Tombol biru <b>≡ Menu</b> & daftar perintah berhasil disinkronkan ke Telegram!", {
    parse_mode: "HTML",
  });
});

bot.command("katalog", async (ctx) => {
  if (!ctx.from) return;
  await Promise.all([clearUserState(ctx.from.id), showKatalog(ctx, false)]);
});

bot.command("profil", async (ctx) => {
  if (!ctx.from) return;
  await Promise.all([clearUserState(ctx.from.id), showProfil(ctx, false)]);
});

bot.command("riwayat", async (ctx) => {
  if (!ctx.from) return;
  await Promise.all([clearUserState(ctx.from.id), showRiwayatPesanan(ctx, false)]);
});

bot.command("panduan", async (ctx) => {
  if (!ctx.from) return;
  const kb = new InlineKeyboard()
    .text("🛍️ Mulai Beli", "menu_katalog").primary()
    .text("💰 Topup Saldo", "menu_topup").primary()
    .row()
    .text("🔙 Kembali ke Menu", "menu_start");
  await Promise.all([
    clearUserState(ctx.from.id),
    ctx.reply(buildPanduanText(), { parse_mode: "HTML", reply_markup: kb }),
  ]);
});

bot.command("bantuan", async (ctx) => {
  if (!ctx.from) return;
  await Promise.all([
    clearUserState(ctx.from.id),
    ctx.reply(buildAdminContactText(ctx.from.id), {
      parse_mode: "HTML",
      reply_markup: buildAdminContactKeyboard(),
    }),
  ]);
});

bot.callbackQuery("menu_start", async (ctx) => {
  void ctx.answerCallbackQuery().catch(() => {});
  await Promise.all([clearUserState(ctx.from.id), showMainMenu(ctx, true)]);
});

bot.callbackQuery("cancel_state", async (ctx) => {
  void ctx.answerCallbackQuery().catch(() => {});
  await Promise.all([clearUserState(ctx.from.id), showMainMenu(ctx, true)]);
});

// ==================== 2. MENU: KATALOG & DETAIL PRODUK ====================
bot.callbackQuery("menu_katalog", async (ctx) => {
  void ctx.answerCallbackQuery().catch(() => {});
  await Promise.all([clearUserState(ctx.from.id), showKatalog(ctx, true)]);
});

bot.callbackQuery(/^stok_habis_/, async (ctx) => {
  await ctx.answerCallbackQuery({ text: "⚠️ Maaf, stok produk ini sedang habis!", show_alert: true });
});

bot.callbackQuery(/^detail_(\d+)$/, async (ctx) => {
  const productId = Number(ctx.match[1]);
  const [, product] = await Promise.all([clearUserState(ctx.from.id), getProductById(productId)]);

  if (!product || !product.is_active || product.stock <= 0) {
    await ctx.answerCallbackQuery({ text: "⚠️ Produk tidak ditemukan atau stok kosong.", show_alert: true });
    return;
  }

  void ctx.answerCallbackQuery().catch(() => {});

  const keyboard = new InlineKeyboard();
  const opsiJumlah = [1, 2, 5, 10].filter((jml) => jml <= product.stock);
  if (!opsiJumlah.includes(1) && product.stock >= 1) opsiJumlah.unshift(1);

  for (let i = 0; i < opsiJumlah.length; i++) {
    const jml = opsiJumlah[i];
    keyboard.text(`🛒 Beli ${jml}`, `checkout_${product.id}_${jml}`).primary();
    if (i % 2 === 1) keyboard.row();
  }
  if (opsiJumlah.length % 2 === 1) keyboard.row();

  if (product.stock > 1) {
    keyboard.text("✏️ Jumlah Lain", `custom_qty_${product.id}`).primary().row();
  }
  keyboard.text("🔙 Kembali ke Katalog", "menu_katalog");

  const defaultDesc =
    product.delivery_type === "MANUAL"
      ? "Pengiriman manual via Admin setelah pembayaran terverifikasi."
      : "Pengiriman otomatis file .txt langsung di obrolan ini.";

  const grosirInfo =
    product.wholesale_min_qty && product.wholesale_price && product.wholesale_price < product.price
      ? `🔥 <b>Harga Grosir:</b> ${formatRupiah(product.wholesale_price)}/item <i>(min beli ${product.wholesale_min_qty} item)</i>\n`
      : "";

  const teksDetail =
    `📦 <b>DETAIL PRODUK: ${escapeHtml(product.name.toUpperCase())}</b>\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `💵 <b>Harga Satuan:</b> ${formatRupiah(product.price)}\n` +
    grosirInfo +
    `📊 <b>Sisa Stok:</b> ${product.stock} item\n` +
    `🚚 <b>Pengiriman:</b> ${product.delivery_type === "MANUAL" ? "🤝 Manual Admin" : "⚡ Otomatis File .txt"}\n` +
    `📝 <b>Keterangan:</b>\n${escapeHtml(product.description || defaultDesc)}\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    "Pilih jumlah pembelian:";

  try {
    await ctx.editMessageText(teksDetail, { reply_markup: keyboard, parse_mode: "HTML" });
  } catch {
    await ctx.reply(teksDetail, { reply_markup: keyboard, parse_mode: "HTML" });
  }
});

bot.callbackQuery(/^custom_qty_(\d+)$/, async (ctx) => {
  const productId = Number(ctx.match[1]);
  const product = await getProductById(productId);
  if (!product || !product.is_active || product.stock <= 0) {
    return ctx.answerCallbackQuery({ text: "⚠️ Produk habis.", show_alert: true });
  }
  try {
    await ctx.answerCallbackQuery();
  } catch {}

  await setUserState(ctx.from.id, "AWAITING_BUY_QTY", { product_id: product.id });
  const kb = new InlineKeyboard().text("❌ Batal", "cancel_state").danger();
  await ctx.editMessageText(
    `✏️ <b>MASUKKAN JUMLAH PEMBELIAN</b>\n` +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `📦 <b>Produk:</b> ${escapeHtml(product.name)}\n` +
      `💵 <b>Harga Satuan:</b> ${formatRupiah(product.price)}\n` +
      `📊 <b>Maksimal Stok:</b> ${product.stock} item\n\n` +
      `Ketik jumlah item yang ingin dibeli (1 – ${product.stock}):`,
    { parse_mode: "HTML", reply_markup: kb }
  );
});

bot.callbackQuery(/^checkout_(\d+)_(\d+)$/, async (ctx) => {
  const productId = Number(ctx.match[1]);
  const qty = Number(ctx.match[2]);
  void ctx.answerCallbackQuery().catch(() => {});
  await clearUserState(ctx.from.id);
  await showCheckoutPaymentOptions(ctx, productId, qty, true);
});

bot.callbackQuery(/^co_vch_(\d+)_(\d+)$/, async (ctx) => {
  const productId = Number(ctx.match[1]);
  const qty = Number(ctx.match[2]);
  void ctx.answerCallbackQuery().catch(() => {});

  await setUserState(ctx.from.id, "AWAITING_CHECKOUT_VOUCHER", {
    product_id: productId,
    quantity: qty,
  });

  const activeDiscounts = await getUserActiveDiscountVouchers(ctx.from.id);
  const ownedSection =
    activeDiscounts.length > 0
      ? "\n\n🎫 <b>Voucher Diskon di Akun Anda:</b>\n" +
        activeDiscounts
          .map(
            (v) =>
              `• <code>${escapeHtml(v.code)}</code> — ${escapeHtml(formatDiscountLabel(v.discountPercent, v.maxDiscount, v.minPurchase))}`
          )
          .join("\n")
      : "";

  const kb = new InlineKeyboard()
    .text("🔙 Kembali ke Checkout", `checkout_${productId}_${qty}`)
    .danger();

  const msg =
    "🎟️ <b>MASUKKAN KODE VOUCHER DISKON</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    "Ketik kode voucher diskon persenan Anda (contoh: <code>DISKON10</code> atau <code>DISKON20</code>):" +
    ownedSection;

  try {
    await ctx.editMessageText(msg, { parse_mode: "HTML", reply_markup: kb });
  } catch {
    await ctx.reply(msg, { parse_mode: "HTML", reply_markup: kb });
  }
});

bot.callbackQuery(/^co_novch_(\d+)_(\d+)$/, async (ctx) => {
  const productId = Number(ctx.match[1]);
  const qty = Number(ctx.match[2]);
  void ctx.answerCallbackQuery({ text: "Voucher dilepas dari pesanan ini." }).catch(() => {});
  await clearUserState(ctx.from.id);
  await showCheckoutPaymentOptions(ctx, productId, qty, true, { voucherCode: null });
});

// ==================== 3. PEMBAYARAN HYBRID: SALDO INSTAN ====================
bot.callbackQuery(/^pay_saldo_(\d+)_(\d+)(?:_([A-Z0-9_-]+))?$/, async (ctx) => {
  const productId = Number(ctx.match[1]);
  const quantity = Number(ctx.match[2]);
  const voucherCode = ctx.match[3] || "";

  void ctx.answerCallbackQuery().catch(() => {});
  void ctx.replyWithChatAction("upload_document").catch(() => {});

  const [product] = await Promise.all([getProductById(productId), ensureUser(ctx.from)]);

  if (!product || !product.is_active || product.stock < quantity) {
    await ctx.reply("⚠️ Maaf, stok produk tidak mencukupi.");
    return;
  }

  const { subtotal } = calculateOrderPricing(product, quantity);
  let discountAmount = 0;
  let finalTotal = subtotal;
  let voucherWasPreclaimed = false;

  if (voucherCode) {
    const vRes = await useOrReserveDiscountVoucher(voucherCode, ctx.from.id, "USED", subtotal);
    if (!vRes.ok) {
      const kb = new InlineKeyboard().text("🔙 Kembali ke Checkout", `checkout_${product.id}_${quantity}`).primary();
      await ctx.reply(`❌ <b>Voucher diskon tidak dapat dipakai</b>\n${escapeHtml(vRes.reason)}`, {
        parse_mode: "HTML",
        reply_markup: kb,
      });
      return;
    }
    voucherWasPreclaimed = vRes.wasPreclaimed;
    const calc = calculatePercentDiscount(subtotal, vRes.discountPercent, vRes.maxDiscount);
    discountAmount = calc.discountAmount;
    finalTotal = calc.finalTotal;
  }

  // Atomic balance deduction (mustahil saldo minus walau klik ganda!)
  if (finalTotal > 0) {
    const deduction = await deductUserBalance(ctx.from.id, finalTotal);
    if (!deduction.success) {
      if (voucherCode) {
        await releaseDiscountVoucher(voucherCode, ctx.from.id, !voucherWasPreclaimed);
      }
      const kb = new InlineKeyboard().text("💰 Topup Saldo Sekarang", "menu_topup").primary();
      await ctx.reply(
        `⚠️ <b>Saldo tidak mencukupi!</b>\n` +
          `Total belanja: <b>${formatRupiah(finalTotal)}</b>\n` +
          `Saldo Anda: <b>${formatRupiah(deduction.newBalance)}</b>`,
        { parse_mode: "HTML", reply_markup: kb }
      );
      return;
    }
  }

  const invoice = `SALDO-${ctx.from.id}-${Date.now().toString().slice(-6)}`;
  const trxPayload: Record<string, any> = {
    user_id: ctx.from.id,
    user_name: ctx.from.first_name || "User",
    username: ctx.from.username || null,
    product_id: product.id,
    quantity,
    amount: finalTotal,
    total_amount: finalTotal,
    payment_method: "SALDO",
    invoice,
    status: "SELESAI",
    paid_at: new Date().toISOString(),
  };
  if (voucherCode) {
    trxPayload.voucher_code = voucherCode;
    trxPayload.discount_amount = discountAmount;
  }

  const { data: newTrx, error } = await supabase
    .from("transactions")
    .insert(trxPayload)
    .select("*, products(*)")
    .single();

  if (error || !newTrx) {
    console.error("Insert trx saldo error:", error);
    if (voucherCode) {
      await releaseDiscountVoucher(voucherCode, ctx.from.id, !voucherWasPreclaimed);
    }
    // Kembalikan saldo jika gagal mencatat transaksi
    if (finalTotal > 0) {
      await supabase.rpc("admin_add_user_balance", {
        p_user_id: ctx.from.id,
        p_amount: finalTotal,
        p_source: "AUTO_REFUND",
        p_note: "Gagal mencatat transaksi saldo",
        p_invoice: `REFUND-ERR-${Date.now()}`,
      });
    }
    await ctx.reply("❌ Terjadi kesalahan sistem. Saldo Anda telah dikembalikan otomatis.");
    return;
  }

  if (voucherCode) {
    await linkDiscountVoucherToTransaction(voucherCode, ctx.from.id, Number(newTrx.id));
  }

  await ctx.deleteMessage().catch(() => {});
  await fulfillPaidOrder(bot, newTrx, { autoRefundOnOutOfStock: true });
});

// ==================== 4. PEMBAYARAN HYBRID: QRIS LANGSUNG ====================
bot.callbackQuery(/^pay_qris_(\d+)_(\d+)(?:_([A-Z0-9_-]+))?$/, async (ctx) => {
  const productId = Number(ctx.match[1]);
  const quantity = Number(ctx.match[2]);
  const voucherCode = ctx.match[3] || "";

  void ctx.answerCallbackQuery().catch(() => {});
  void ctx.replyWithChatAction("upload_photo").catch(() => {});

  const allowed = await checkQrisCreationAllowed(ctx, ctx.from.id);
  if (!allowed) return;

  const [product] = await Promise.all([getProductById(productId), ensureUser(ctx.from)]);
  if (!product || !product.is_active || product.stock < quantity) {
    await ctx.reply("⚠️ Stok tidak mencukupi untuk jumlah pembelian ini.");
    return;
  }

  const { subtotal } = calculateOrderPricing(product, quantity);
  let discountAmount = 0;
  let finalTotal = subtotal;
  let voucherWasPreclaimed = false;

  if (voucherCode) {
    const vRes = await useOrReserveDiscountVoucher(voucherCode, ctx.from.id, "RESERVED", subtotal);
    if (!vRes.ok) {
      const kb = new InlineKeyboard().text("🔙 Kembali ke Checkout", `checkout_${product.id}_${quantity}`).primary();
      await ctx.reply(`❌ <b>Voucher diskon tidak dapat dipakai</b>\n${escapeHtml(vRes.reason)}`, {
        parse_mode: "HTML",
        reply_markup: kb,
      });
      return;
    }
    voucherWasPreclaimed = vRes.wasPreclaimed;
    const calc = calculatePercentDiscount(subtotal, vRes.discountPercent, vRes.maxDiscount);
    discountAmount = calc.discountAmount;
    finalTotal = calc.finalTotal;
  }

  if (finalTotal < MIN_QRIS_AMOUNT || finalTotal > MAX_QRIS_AMOUNT) {
    if (voucherCode) {
      await releaseDiscountVoucher(voucherCode, ctx.from.id, !voucherWasPreclaimed);
    }
    const kb = new InlineKeyboard().text("💰 Topup Saldo", "menu_topup").primary();
    await ctx.reply(
      `⚠️ Pembayaran QRIS langsung hanya untuk nominal <b>${formatRupiah(MIN_QRIS_AMOUNT)}</b> – <b>${formatRupiah(MAX_QRIS_AMOUNT)}</b>. Silakan gunakan pembayaran Saldo.`,
      { parse_mode: "HTML", reply_markup: kb }
    );
    return;
  }

  const suffix = `${Date.now().toString().slice(-6)}${Math.floor(Math.random() * 90 + 10)}`;
  const orderId = `TT-TRX-${ctx.from.id}-${suffix}`;

  let payment;
  try {
    payment = await createCashiPayment({
      amount: finalTotal,
      orderId,
      passFeeToBuyer: true,
      feePercent: 0.7,
    });
  } catch (err: any) {
    console.error("createCashiPayment order error:", err);
    if (voucherCode) {
      await releaseDiscountVoucher(voucherCode, ctx.from.id, !voucherWasPreclaimed);
    }
    await ctx.reply("❌ Gagal membuat tagihan QRIS. Silakan coba lagi atau bayar pakai Saldo.");
    return;
  }

  const trxPayload: Record<string, any> = {
    user_id: ctx.from.id,
    user_name: ctx.from.first_name || "User",
    username: ctx.from.username || null,
    product_id: product.id,
    quantity,
    amount: payment.baseAmount,
    total_amount: payment.totalAmount,
    payment_method: "QRIS",
    payment_id: payment.orderId,
    invoice: payment.orderId,
    expired_at: payment.expiredAt,
    status: "MENUNGGU_PEMBAYARAN",
  };
  if (voucherCode) {
    trxPayload.voucher_code = voucherCode;
    trxPayload.discount_amount = discountAmount;
  }

  const { data: newTrx, error } = await supabase
    .from("transactions")
    .insert(trxPayload)
    .select("*")
    .single();

  if (error || !newTrx) {
    console.error("Insert trx QRIS error:", error);
    if (voucherCode) {
      await releaseDiscountVoucher(voucherCode, ctx.from.id, !voucherWasPreclaimed);
    }
    await ctx.reply("❌ Gagal membuat transaksi. Silakan coba kembali.");
    return;
  }

  if (voucherCode) {
    await linkDiscountVoucherToTransaction(voucherCode, ctx.from.id, Number(newTrx.id));
  }

  const invoiceKeyboard = new InlineKeyboard()
    .text("🔄 Cek Pembayaran", `cek_bayar_${newTrx.id}`).primary()
    .text("🔴 Batalkan Pesanan", `batal_${newTrx.id}`).danger()
    .row()
    .text("💬 Bantuan Admin", "menu_admin");

  const discountLine =
    voucherCode && discountAmount > 0
      ? `🎟️ <b>Voucher Diskon:</b> <code>${escapeHtml(voucherCode)}</code> (-${formatRupiah(discountAmount)})\n`
      : "";

  const teksInvoice =
    `🧾 <b>INVOICE PEMBAYARAN #TRX-${newTrx.id}</b>\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `🆔 <b>Kode:</b> <code>${escapeHtml(payment.orderId)}</code>\n` +
    `📦 <b>Produk:</b> ${escapeHtml(product.name)}\n` +
    `🔢 <b>Jumlah:</b> ${quantity} item\n` +
    discountLine +
    `💰 <b>Subtotal:</b> ${formatRupiah(payment.baseAmount)}\n` +
    `🏷️ <b>Biaya Layanan:</b> ${formatRupiah(payment.feeAndUnique)}\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `💵 <b>TOTAL BAYAR:</b> <code>${formatRupiah(payment.totalAmount)}</code>\n` +
    `⏳ <b>Berlaku ${QRIS_EXPIRE_MINUTES} Menit Hingga:</b> ${formatWib(payment.expiredAt)}\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    "📌 <b>PETUNJUK BAYAR:</b>\n" +
    "1. Scan QRIS di atas via <b>DANA, GoPay, OVO, ShopeePay, BCA, atau m-Banking</b>.\n" +
    "2. Setelah transfer berhasil, tekan tombol <b>🔄 Cek Pembayaran</b> di bawah agar produk langsung dikirim.\n" +
    `3. QRIS otomatis kadaluarsa dalam <b>${QRIS_EXPIRE_MINUTES} menit</b> jika belum dibayar.`;

  await ctx.deleteMessage().catch(() => {});

  await ctx.replyWithPhoto(new InputFile(payment.qrBuffer, `${payment.orderId}.png`), {
    caption: teksInvoice,
    parse_mode: "HTML",
    reply_markup: invoiceKeyboard,
  });
});

// ==================== 5. HANDLER: CEK STATUS & BATAL PESANAN ====================
bot.callbackQuery(/^cek_bayar_(\d+)$/, async (ctx) => {
  const trxId = Number(ctx.match[1]);
  void ctx.answerCallbackQuery().catch(() => {});

  const { data: trx } = await supabase
    .from("transactions")
    .select("*, products(*)")
    .eq("id", trxId)
    .maybeSingle();

  if (!trx || Number(trx.user_id) !== ctx.from.id) {
    await ctx.reply("❌ Transaksi tidak ditemukan.");
    return;
  }

  if (trx.status === "SELESAI") {
    await ctx.deleteMessage().catch(() => {});
    await ctx.reply("✅ <b>Pembayaran lunas! Produk telah dikirimkan ke chat ini.</b>", {
      parse_mode: "HTML",
    });
    return;
  }

  if (trx.status === "REFUND_SALDO") {
    await ctx.reply("↩️ Transaksi ini sudah di-refund otomatis ke Saldo Bot Anda karena stok habis.");
    return;
  }

  if (trx.status === "BATAL" || trx.status === "DITOLAK" || trx.status === "EXPIRED") {
    await ctx.reply(`⚠️ Pesanan ini sudah berstatus <b>${escapeHtml(trx.status)}</b>.`, {
      parse_mode: "HTML",
    });
    return;
  }

  // Transaksi QRIS
  const orderKey = String(trx.invoice || trx.payment_id || "");
  if (orderKey) {
    let statusRes;
    try {
      statusRes = await checkCashiStatus(orderKey);
    } catch (err: any) {
      console.error("checkCashiStatus order error:", err);
      await ctx.reply("⚠️ Gagal menghubungi server pembayaran. Coba klik <b>🔄 Cek Pembayaran</b> beberapa detik lagi.", {
        parse_mode: "HTML",
      });
      return;
    }

    const expectedTotal = Number(trx.total_amount || trx.amount);

    if (statusRes.isPaid) {
      // Atomic claim: 100% cegah dobel kirim file .txt!
      const claimed = await claimTransactionPaid(Number(trx.id));
      await ctx.deleteMessage().catch(() => {});
      if (!claimed) {
        await ctx.reply("✅ Pesanan ini sudah diproses dan dikirimkan.");
        return;
      }
      await finalizeDiscountVoucherByTrx(Number(trx.id));
      await fulfillPaidOrder(bot, trx, { autoRefundOnOutOfStock: true });
      return;
    }

    const isPastExpired = trx.expired_at && new Date(trx.expired_at).getTime() < Date.now();
    if (statusRes.isExpiredOrFailed || isPastExpired) {
      await supabase
        .from("transactions")
        .update({ status: "EXPIRED" })
        .eq("id", trx.id)
        .eq("status", "MENUNGGU_PEMBAYARAN");
      await releaseDiscountVoucherByTrx(Number(trx.id));
      await ctx.deleteMessage().catch(() => {});
      const kb = new InlineKeyboard().text("🛍️ Buka Katalog", "menu_katalog").primary();
      await ctx.reply(
        `⌛ <b>Invoice pesanan telah kadaluarsa (melewati batas ${QRIS_EXPIRE_MINUTES} menit).</b> Silakan buat pesanan baru.`,
        {
          parse_mode: "HTML",
          reply_markup: kb,
        }
      );
      return;
    }

    await ctx.reply(
      "⏳ <b>MENUNGGU PEMBAYARAN</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `Tagihan: <b>${formatRupiah(expectedTotal)}</b>\n` +
        `Berlaku Hingga: ${formatWib(trx.expired_at)}\n\n` +
        "Pembayaran belum terdeteksi. Jika Anda baru saja transfer, tunggu 5–10 detik lalu tekan <b>🔄 Cek Pembayaran</b> kembali.",
      { parse_mode: "HTML" }
    );
    return;
  }

  // Fallback transaksi lama
  await ctx.reply(
    "⏳ <b>MENUNGGU PEMBAYARAN</b>\n" +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `Tagihan: <b>${formatRupiah(Number(trx.amount))}</b>\n\n` +
      "Menunggu verifikasi pembayaran otomatis.",
    { parse_mode: "HTML" }
  );
});

bot.callbackQuery(/^batal_(\d+)$/, async (ctx) => {
  const trxId = Number(ctx.match[1]);
  void ctx.answerCallbackQuery().catch(() => {});

  const { data: trx } = await supabase
    .from("transactions")
    .select("*, products(*)")
    .eq("id", trxId)
    .maybeSingle();

  if (!trx || Number(trx.user_id) !== ctx.from.id) {
    await ctx.reply("❌ Transaksi tidak ditemukan.");
    return;
  }

  if (trx.status !== "MENUNGGU_PEMBAYARAN") {
    await ctx.reply(`⚠️ Pesanan ini sudah berstatus <b>${escapeHtml(trx.status)}</b>.`, {
      parse_mode: "HTML",
    });
    return;
  }

  // Pengaman ekstra: cek sekali sebelum membatalkan!
  const orderKey = String(trx.invoice || trx.payment_id || "");
  if (orderKey) {
    try {
      const statusRes = await checkCashiStatus(orderKey, { timeoutMs: 6000 });
      if (statusRes.isPaid) {
        const claimed = await claimTransactionPaid(Number(trx.id));
        try {
          await ctx.deleteMessage();
        } catch {}
        if (claimed) {
          await finalizeDiscountVoucherByTrx(Number(trx.id));
          await fulfillPaidOrder(bot, trx, { autoRefundOnOutOfStock: true });
        }
        return;
      }
    } catch {}
  }

  await supabase
    .from("transactions")
    .update({ status: "BATAL" })
    .eq("id", trxId)
    .eq("status", "MENUNGGU_PEMBAYARAN");
  await releaseDiscountVoucherByTrx(trxId);

  try {
    await ctx.deleteMessage();
  } catch {}

  const keyboard = new InlineKeyboard()
    .text("🛍️ Buka Katalog", "menu_katalog").primary()
    .text("🏠 Menu Utama", "menu_start");

  await ctx.reply("🛑 <b>Pesanan telah dibatalkan.</b> Silakan pesan kembali jika membutuhkan item.", {
    reply_markup: keyboard,
    parse_mode: "HTML",
  });
});

// ==================== 6. MENU PROFIL, RIWAYAT, PANDUAN, ADMIN ====================
bot.callbackQuery("menu_profil", async (ctx) => {
  void ctx.answerCallbackQuery().catch(() => {});
  await Promise.all([clearUserState(ctx.from.id), showProfil(ctx, true)]);
});

bot.callbackQuery("menu_riwayat", async (ctx) => {
  void ctx.answerCallbackQuery().catch(() => {});
  await Promise.all([clearUserState(ctx.from.id), showRiwayatPesanan(ctx, true)]);
});

bot.callbackQuery("menu_riwayat_topup", async (ctx) => {
  void ctx.answerCallbackQuery().catch(() => {});
  await Promise.all([clearUserState(ctx.from.id), showRiwayatTopup(ctx, true)]);
});

bot.callbackQuery("menu_panduan", async (ctx) => {
  void ctx.answerCallbackQuery().catch(() => {});
  const keyboard = new InlineKeyboard()
    .text("🛍️ Mulai Beli", "menu_katalog").primary()
    .text("💰 Topup Saldo", "menu_topup").primary()
    .row()
    .text("🔙 Kembali ke Menu", "menu_start");

  try {
    await ctx.editMessageText(buildPanduanText(), { reply_markup: keyboard, parse_mode: "HTML" });
  } catch {
    await ctx.reply(buildPanduanText(), { reply_markup: keyboard, parse_mode: "HTML" });
  }
});

bot.callbackQuery("menu_admin", async (ctx) => {
  void ctx.answerCallbackQuery().catch(() => {});
  try {
    await ctx.editMessageText(buildAdminContactText(ctx.from.id), {
      reply_markup: buildAdminContactKeyboard(),
      parse_mode: "HTML",
    });
  } catch {
    await ctx.reply(buildAdminContactText(ctx.from.id), {
      reply_markup: buildAdminContactKeyboard(),
      parse_mode: "HTML",
    });
  }
});

// ==================== 7. REGISTER MODUL TOPUP, VOUCHER, GARANSI, BANTUAN & ADMIN ====================
registerTopupHandlers(bot);
registerVoucherHandlers(bot);
registerWarrantyHandlers(bot);
registerSupportHandlers(bot);
registerAdminHandlers(bot);

// ==================== 8. ROUTER STATE INPUT ====================
bot.on("message:document", async (ctx) => {
  if (!ctx.from) return;
  const userState = await getUserState(ctx.from.id);
  if (!userState) return;
  if (isAdmin(ctx.from.id)) {
    if (userState.state.startsWith("ADM_CLAIM_")) {
      await handleAdminClaimInput(bot, ctx, userState);
      return;
    }
    await handleAdminStateInput(bot, ctx, userState);
  }
});

bot.on("message:photo", async (ctx) => {
  if (!ctx.from) return;
  const userState = await getUserState(ctx.from.id);
  if (!userState) return;
  if (userState.state === "AWAITING_CLAIM_REASON" || userState.state === "USER_CLAIM_CHAT") {
    await handleBuyerClaimInput(bot, ctx, userState);
    return;
  }
  if (userState.state === "AWAITING_SUPPORT_MSG" || userState.state === "USER_SUPPORT_CHAT") {
    await handleBuyerSupportInput(bot, ctx, userState);
    return;
  }
  if (userState.state === "ADM_CLAIM_CHAT" && isAdmin(ctx.from.id)) {
    await handleAdminClaimInput(bot, ctx, userState);
    return;
  }
  if (userState.state === "ADM_SUPPORT_CHAT" && isAdmin(ctx.from.id)) {
    await handleAdminSupportInput(bot, ctx, userState);
  }
});

bot.on("message:text", async (ctx) => {
  if (!ctx.from) return;
  const text = ctx.message.text.trim();

  // Abaikan command tidak dikenal agar tidak bentrok dengan state
  if (text.startsWith("/")) return;

  // Cek apakah user/admin sedang berada di dalam state interaktif
  const userState = await getUserState(ctx.from.id);
  if (!userState) return;

  if (userState.state === "AWAITING_TOPUP_AMOUNT") {
    await handleTopupCustomInput(ctx, text);
    return;
  }

  if (userState.state === "AWAITING_VOUCHER_CODE" || userState.state === "ADM_CREATE_VOUCHER") {
    await handleVoucherStateInput(ctx, userState);
    return;
  }

  if (userState.state === "AWAITING_CHECKOUT_VOUCHER") {
    const productId = Number(userState.payload?.product_id);
    const quantity = Math.max(1, Number(userState.payload?.quantity || 1));
    const product = await getProductById(productId);
    if (!product || !product.is_active || product.stock < quantity) {
      await clearUserState(ctx.from.id);
      await ctx.reply("⚠️ Produk sudah tidak tersedia atau stok habis.");
      return;
    }
    const { subtotal } = calculateOrderPricing(product, quantity);
    const check = await previewDiscountVoucherForUser(text, ctx.from.id, subtotal);
    if (!check.ok || !check.voucher) {
      const kb = new InlineKeyboard()
        .text("🔙 Kembali ke Checkout", `checkout_${productId}_${quantity}`)
        .danger();
      await ctx.reply(
        `❌ <b>Kode Diskon Tidak Berlaku</b>\n${escapeHtml(check.reason)}\n\nKetik kode lain atau kembali ke checkout:`,
        { parse_mode: "HTML", reply_markup: kb }
      );
      return;
    }
    await clearUserState(ctx.from.id);
    await showCheckoutPaymentOptions(ctx, productId, quantity, false, {
      voucherCode: check.voucher.code,
    });
    return;
  }

  if (userState.state === "AWAITING_CLAIM_REASON" || userState.state === "USER_CLAIM_CHAT") {
    await handleBuyerClaimInput(bot, ctx, userState);
    return;
  }

  if (userState.state === "AWAITING_SUPPORT_MSG" || userState.state === "USER_SUPPORT_CHAT") {
    await handleBuyerSupportInput(bot, ctx, userState);
    return;
  }

  if (userState.state === "AWAITING_BUY_QTY") {
    const productId = Number(userState.payload?.product_id);
    const product = await getProductById(productId);
    if (!product || !product.is_active || product.stock <= 0) {
      await clearUserState(ctx.from.id);
      await ctx.reply("⚠️ Produk sudah tidak tersedia atau stok habis.");
      return;
    }

    const qty = Number(text.replace(/[^\d]/g, ""));
    if (!Number.isSafeInteger(qty) || qty < 1 || qty > product.stock) {
      const kb = new InlineKeyboard().text("❌ Batal", "cancel_state").danger();
      await ctx.reply(
        `⚠️ Jumlah tidak valid. Masukkan angka antara <b>1</b> sampai <b>${product.stock}</b>.`,
        { parse_mode: "HTML", reply_markup: kb }
      );
      return;
    }

    await clearUserState(ctx.from.id);
    await showCheckoutPaymentOptions(ctx, product.id, qty, false);
    return;
  }

  if (userState.state.startsWith("ADM_CLAIM_") && isAdmin(ctx.from.id)) {
    await handleAdminClaimInput(bot, ctx, userState);
    return;
  }

  if (userState.state.startsWith("ADM_SUPPORT_") && isAdmin(ctx.from.id)) {
    await handleAdminSupportInput(bot, ctx, userState);
    return;
  }

  if (userState.state.startsWith("ADM_") && isAdmin(ctx.from.id)) {
    await handleAdminStateInput(bot, ctx, userState);
  }
});

// ==================== VERCEL HANDLER (WEBHOOK_SECRET + MENU BIRU ≡) ====================
let isBotInitialized = false;

function isValidTelegramSecret(req: VercelRequest): boolean {
  if (!WEBHOOK_SECRET) {
    console.warn("WEBHOOK_SECRET belum diatur di Vercel Environment Variables!");
    return true;
  }
  const rawHeader = req.headers["x-telegram-bot-api-secret-token"];
  const received = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!received) return false;

  const a = Buffer.from(received, "utf8");
  const b = Buffer.from(WEBHOOK_SECRET, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function setupTelegramMenuButton() {
  try {
    await Promise.all([
      bot.api.setMyCommands(USER_MENU_COMMANDS),
      bot.api.setMyCommands(ADMIN_MENU_COMMANDS, {
        scope: { type: "chat", chat_id: ADMIN_ID },
      }),
      bot.api.setChatMenuButton({
        menu_button: { type: "commands" },
      }),
    ]);
  } catch (err) {
    console.error("setupTelegramMenuButton warning:", err);
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method === "POST") {
    if (!isValidTelegramSecret(req)) {
      console.warn("Rejected webhook POST: invalid secret token");
      return res.status(401).json({ ok: false, error: "Unauthorized" });
    }
    try {
      if (!isBotInitialized) {
        await bot.init();
        isBotInitialized = true;
      }
      await bot.handleUpdate(req.body);
      return res.status(200).json({ ok: true });
    } catch (err: any) {
      console.error("Error webhook bot:", err);
      return res.status(500).json({ error: err.message });
    }
  }
  return res.status(200).send("Bot webhook is running!");
}
