import { Bot, Context, InlineKeyboard, InputFile } from "grammy";
import { ADMIN_ID, escapeHtml, formatRupiah, isAdmin } from "./config.js";
import {
  buildBuyerAccountSummaryHtml,
  enrichCookieStockLines,
  extractShopeeUserId,
  summarizeEnrichResult,
  summarizeUserIds,
} from "./cookieFormat.js";
import { downloadTelegramTextFile } from "./admin.js";
import {
  adminAddUserBalance,
  clearUserState,
  getProductById,
  setUserState,
  supabase,
  syncProductStock,
  UserState,
} from "./supabase.js";

function buildLiveChatAdminControls(trxId: number, buyerId: number): InlineKeyboard {
  return new InlineKeyboard()
    .text("📦 Ambil Stok", `adm_claim_stock_${trxId}_${buyerId}`).success()
    .text("💳 Tambah/Refund Saldo", `adm_claim_refund_${trxId}_${buyerId}`).success()
    .row()
    .text("📤 Kirim Manual (.txt)", `adm_claim_send_${trxId}_${buyerId}`).primary()
    .text("💬 Balas Chat", `adm_claim_chat_${trxId}_${buyerId}`).primary()
    .row()
    .text("🔚 Akhiri Live Chat", `adm_claim_endchat_${trxId}_${buyerId}`).danger();
}

async function executeClaimRefundBalance(
  bot: Bot,
  ctx: Context,
  params: {
    trxId: number;
    targetUserId: number;
    productName: string;
    amount: number;
    note?: string;
  }
): Promise<boolean> {
  const { trxId, targetUserId, productName, amount, note } = params;
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    await ctx.reply("⚠️ Nominal saldo harus angka > 0.");
    return false;
  }

  const invoice = `GARANSI-SALDO-TRX${trxId}-${Date.now()}`;
  const finalNote = note?.trim() || `Refund / Kompensasi Garansi #TRX-${trxId} (${productName})`;

  let newBalance: number;
  try {
    newBalance = await adminAddUserBalance(targetUserId, amount, "AUTO_REFUND", finalNote, invoice);
  } catch (err: any) {
    await ctx.reply(
      `❌ <b>Gagal menambahkan saldo garansi!</b>\n<code>${escapeHtml(err?.message || String(err))}</code>`,
      { parse_mode: "HTML" }
    );
    return false;
  }

  await clearUserState(targetUserId);

  const buyerKb = new InlineKeyboard()
    .text("🛍️ Beli Produk Lagi", "menu_katalog").primary()
    .text("🏠 Menu Utama", "menu_start");

  let notifiedBuyer = true;
  try {
    await bot.api.sendMessage(
      targetUserId,
      `🛡️ <b>CLAIM GARANSI #TRX-${trxId} — SALDO DITAMBAHKAN!</b>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `📦 <b>Produk:</b> ${escapeHtml(productName)}\n` +
        `➕ <b>Saldo Masuk:</b> ${formatRupiah(amount)}\n` +
        `📝 <b>Catatan:</b> ${escapeHtml(finalNote)}\n` +
        `💰 <b>Saldo Anda Sekarang:</b> <code>${formatRupiah(newBalance)}</code>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Saldo langsung siap dipakai untuk transaksi kembali. Terima kasih!",
      { parse_mode: "HTML", reply_markup: buyerKb }
    );
  } catch {
    notifiedBuyer = false;
  }

  const adminKb = new InlineKeyboard()
    .text("💬 Lanjut Live Chat User Ini", `adm_claim_chat_${trxId}_${targetUserId}`).primary()
    .row()
    .text("⚙️ Panel Admin", "adm_panel");

  await ctx.reply(
    "✅ <b>SALDO GARANSI BERHASIL DITAMBAHKAN!</b>\n" +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `🆔 <b>Invoice:</b> #TRX-${trxId}\n` +
      `👤 <b>ID Pembeli:</b> <code>${targetUserId}</code>\n` +
      `➕ <b>Nominal Ditambah:</b> ${formatRupiah(amount)}\n` +
      `💰 <b>Saldo Baru Pembeli:</b> <code>${formatRupiah(newBalance)}</code>\n` +
      `📨 <b>Notif Pembeli:</b> ${notifiedBuyer ? "Terkirim ✅" : "Gagal ⚠️"}`,
    { parse_mode: "HTML", reply_markup: adminKb }
  );

  return true;
}

async function fulfillWarrantyFromStock(
  bot: Bot,
  ctx: Context,
  params: {
    trxId: number;
    targetUserId: number;
    productId: number;
    productName: string;
    qty: number;
  }
): Promise<boolean> {
  const { trxId, targetUserId, productId, productName, qty } = params;

  const { data: candidateItems } = await supabase
    .from("product_stocks")
    .select("id, account_data")
    .eq("product_id", productId)
    .eq("is_used", false)
    .order("id", { ascending: true })
    .limit(qty);

  if (!candidateItems || candidateItems.length < qty) {
    const avail = candidateItems?.length || 0;
    const kb = new InlineKeyboard()
      .text("📤 Kirim Pengganti Manual", `adm_claim_send_${trxId}_${targetUserId}`).primary()
      .row()
      .text("⚙️ Panel Admin", "adm_panel");
    await ctx.reply(
      `⚠️ <b>Stok tidak mencukupi!</b>\nStok tersedia untuk <b>${escapeHtml(productName)}</b> hanya <b>${avail} item</b> (diminta ${qty} item).`,
      { parse_mode: "HTML", reply_markup: kb }
    );
    return false;
  }

  const candidateIds = candidateItems.map((i: any) => i.id);
  const { data: claimedItems } = await supabase
    .from("product_stocks")
    .update({ is_used: true })
    .in("id", candidateIds)
    .eq("is_used", false)
    .select("id, account_data");

  if (!claimedItems || claimedItems.length < qty) {
    if (claimedItems && claimedItems.length > 0) {
      await supabase
        .from("product_stocks")
        .update({ is_used: false })
        .in(
          "id",
          claimedItems.map((i: any) => i.id)
        );
    }
    await ctx.reply("⚠️ Sebagian stok baru saja terambil oleh transaksi bersamaan. Silakan coba lagi.");
    return false;
  }

  const lines = claimedItems.map((item: any) => String(item.account_data).trim());
  const extractedUserIds = lines
    .map((l) => extractShopeeUserId(l))
    .filter((u): u is string => Boolean(u));

  const fileBuffer = Buffer.from(lines.join("\n"), "utf-8");
  const safeProd = productName.replace(/[^a-zA-Z0-9_-]+/g, "_");
  const fileName = `Garansi_${safeProd}_TRX${trxId}.txt`;

  const buyerKb = new InlineKeyboard()
    .text("🛍️ Beli Lagi", "menu_katalog").primary()
    .text("🏠 Menu Utama", "menu_start");

  const buyerAccountSummary = buildBuyerAccountSummaryHtml(lines, 5);

  try {
    await bot.api.sendDocument(targetUserId, new InputFile(fileBuffer, fileName), {
      caption:
        `🛡️ <b>CLAIM GARANSI DISETUJUI — #TRX-${trxId}</b>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `📦 <b>Produk:</b> ${escapeHtml(productName)}\n` +
        `🔢 <b>Jumlah Pengganti:</b> ${claimedItems.length} item\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        buyerAccountSummary +
        "✅ Berkas pengganti garansi terlampir pada file <b>.txt</b> di atas. Terima kasih telah berbelanja!",
      parse_mode: "HTML",
      reply_markup: buyerKb,
    });
  } catch (err: any) {
    // Rollback stok agar tidak hilang jika gagal kirim ke pembeli (misal bot diblokir user)
    await supabase
      .from("product_stocks")
      .update({ is_used: false })
      .in(
        "id",
        claimedItems.map((i: any) => i.id)
      );
    await syncProductStock(productId);
    await ctx.reply(
      `❌ Gagal mengirim file ke pembeli (<code>${targetUserId}</code>): <code>${escapeHtml(err?.message || String(err))}</code>\n\n` +
        "↩️ <i>Stok sudah dikembalikan otomatis ke database.</i>",
      { parse_mode: "HTML" }
    );
    return false;
  }

  const remainingStock = await syncProductStock(productId);
  await clearUserState(targetUserId);

  const adminDoneKb = new InlineKeyboard().text("⚙️ Panel Admin", "adm_panel").primary();
  await ctx.reply(
    "✅ <b>PENGGANTI GARANSI DIKIRIM DARI STOK!</b>\n" +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `🆔 <b>Invoice:</b> #TRX-${trxId}\n` +
      `👤 <b>ID Pembeli:</b> <code>${targetUserId}</code>\n` +
      `📦 <b>Produk:</b> ${escapeHtml(productName)}\n` +
      `📤 <b>Diambil dari Stok:</b> ${claimedItems.length} item (${escapeHtml(fileName)})\n` +
      `📊 <b>Sisa Stok Sekarang:</b> <b>${remainingStock} item</b>` +
      summarizeUserIds(extractedUserIds),
    { parse_mode: "HTML", reply_markup: adminDoneKb }
  );

  if (remainingStock <= 3) {
    try {
      await bot.api.sendMessage(
        ADMIN_ID,
        "⚠️ <b>PERINGATAN STOK MENIPIS!</b>\n\n" +
          `Stok untuk <b>${escapeHtml(productName)}</b> tersisa <b>${remainingStock} item</b>.`,
        { parse_mode: "HTML" }
      );
    } catch {}
  }

  return true;
}

export async function showWarrantyOrderList(ctx: Context, edit = false): Promise<void> {
  if (!ctx.from) return;

  const { data: paidOrders } = await supabase
    .from("transactions")
    .select("id, quantity, amount, products(name)")
    .eq("user_id", ctx.from.id)
    .eq("status", "SELESAI")
    .order("id", { ascending: false })
    .limit(5);

  const kb = new InlineKeyboard();
  if (paidOrders && paidOrders.length > 0) {
    for (const t of paidOrders as any[]) {
      const name = t.products?.name || "Produk";
      const qty = Number(t.quantity || 1);
      kb.text(`🛡️ #TRX-${t.id} | ${name} × ${qty}`, `claim_trx_${t.id}`).primary().row();
    }
  }
  kb.text("💬 Hubungi Admin", "menu_admin")
    .text("🔙 Menu Utama", "menu_start");

  const text =
    "🛡️ <b>CLAIM GARANSI PRODUK</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    (paidOrders && paidOrders.length > 0
      ? "Pilih pesanan yang ingin Anda ajukan claim garansi dari daftar transaksi sukses terakhir di bawah:\n\n" +
        "<i>Setelah memilih, Anda dapat menjelaskan kendala / melampirkan screenshot bukti untuk diteruskan langsung ke Admin.</i>"
      : "Anda belum memiliki transaksi sukses yang dapat diajukan claim garansi.");

  if (edit) {
    try {
      await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb });
      return;
    } catch {}
  }
  await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
}

export async function handleBuyerClaimInput(
  bot: Bot,
  ctx: Context,
  userState: UserState
): Promise<boolean> {
  if (!ctx.from) return false;

  // --- Mode Live Chat Pembeli -> Admin ---
  if (userState.state === "USER_CLAIM_CHAT") {
    const trxId = Number(userState.payload?.trx_id);
    const productName = String(userState.payload?.product_name || "Produk");
    const photoArr = ctx.message?.photo;
    const photoFileId = photoArr && photoArr.length > 0 ? photoArr[photoArr.length - 1].file_id : null;
    const msgText = (ctx.message?.text || ctx.message?.caption || "").trim();

    if (!msgText && !photoFileId) return true;

    const buyerName = ctx.from.first_name || "User";
    const buyerUsername = ctx.from.username ? `@${ctx.from.username}` : "-";
    const header =
      `💬 <b>BALASAN PEMBELI — #TRX-${trxId}</b>\n` +
      `👤 ${escapeHtml(buyerName)} (${escapeHtml(buyerUsername)} | <code>${ctx.from.id}</code>)\n` +
      `📦 ${escapeHtml(productName)}\n` +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `${escapeHtml(msgText || "(Mengirim foto)")}`;

    const adminKb = buildLiveChatAdminControls(trxId, ctx.from.id);

    try {
      if (photoFileId) {
        await bot.api.sendPhoto(ADMIN_ID, photoFileId, {
          caption: header,
          parse_mode: "HTML",
          reply_markup: adminKb,
        });
      } else {
        await bot.api.sendMessage(ADMIN_ID, header, {
          parse_mode: "HTML",
          reply_markup: adminKb,
        });
      }
      await ctx.reply("✅ <i>Pesan Anda diteruskan ke Admin.</i>", { parse_mode: "HTML" });
    } catch (err) {
      console.error("Relay buyer chat to admin error:", err);
    }
    return true;
  }

  if (userState.state !== "AWAITING_CLAIM_REASON") return false;

  const trxId = Number(userState.payload?.trx_id);
  const productName = String(userState.payload?.product_name || "Produk");
  const quantity = Number(userState.payload?.quantity || 1);

  const photoArr = ctx.message?.photo;
  const photoFileId = photoArr && photoArr.length > 0 ? photoArr[photoArr.length - 1].file_id : null;
  const reasonText = (ctx.message?.text || ctx.message?.caption || "").trim();

  if (!reasonText && !photoFileId) {
    const cancelKb = new InlineKeyboard().text("❌ Batal", "cancel_state").danger();
    await ctx.reply(
      "⚠️ Silakan tulis kendala/keterangan (atau kirim foto screenshot bukti beserta keterangannya).",
      { reply_markup: cancelKb }
    );
    return true;
  }

  await clearUserState(ctx.from.id);

  const buyerName = ctx.from.first_name || "User";
  const buyerUsername = ctx.from.username ? `@${ctx.from.username}` : "-";

  const adminTicketText =
    `🛡️ <b>PENGAJUAN CLAIM GARANSI #TRX-${trxId}</b>\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `👤 <b>Pembeli:</b> ${escapeHtml(buyerName)} (${escapeHtml(buyerUsername)})\n` +
    `🆔 <b>ID Telegram:</b> <code>${ctx.from.id}</code>\n` +
    `📦 <b>Produk:</b> ${escapeHtml(productName)} × ${quantity}\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `📝 <b>Kendala Pembeli:</b>\n${escapeHtml(reasonText || "(Melampirkan foto bukti)")}`;

  const adminKb = new InlineKeyboard()
    .text("📦 Ambil dari Stok Produk", `adm_claim_stock_${trxId}_${ctx.from.id}`).success()
    .row()
    .text("💳 Refund / Tambah Saldo", `adm_claim_refund_${trxId}_${ctx.from.id}`).success()
    .row()
    .text("💬 Balas / Live Chat di Bot", `adm_claim_chat_${trxId}_${ctx.from.id}`).primary()
    .row()
    .text("📤 Kirim Manual (.txt / Cookie)", `adm_claim_send_${trxId}_${ctx.from.id}`).primary()
    .row()
    .text("❌ Tolak Claim", `adm_claim_reject_${trxId}_${ctx.from.id}`).danger();

  if (ctx.from.username) {
    adminKb.row().url(`🔗 DM Pribadi (@${ctx.from.username})`, `https://t.me/${ctx.from.username}`);
  }

  try {
    if (photoFileId) {
      await bot.api.sendPhoto(ADMIN_ID, photoFileId, {
        caption: adminTicketText,
        parse_mode: "HTML",
        reply_markup: adminKb,
      });
    } else {
      await bot.api.sendMessage(ADMIN_ID, adminTicketText, {
        parse_mode: "HTML",
        reply_markup: adminKb,
      });
    }
  } catch (err) {
    console.error("Gagal kirim tiket garansi ke admin:", err);
  }

  const userKb = new InlineKeyboard()
    .text("🎫 Buat Tiket Bantuan", "support_new")
    .text("🏠 Menu Utama", "menu_start");

  await ctx.reply(
    "✅ <b>PENGAJUAN CLAIM GARANSI TERKIRIM!</b>\n" +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `🆔 <b>Invoice:</b> #TRX-${trxId}\n` +
      `📦 <b>Produk:</b> ${escapeHtml(productName)}\n\n` +
      "Laporan Anda sudah diteruskan ke Admin. Jika disetujui, pengganti akan langsung dikirim otomatis ke chat ini!",
    { parse_mode: "HTML", reply_markup: userKb }
  );

  return true;
}

export async function handleAdminClaimInput(
  bot: Bot,
  ctx: Context,
  userState: UserState
): Promise<boolean> {
  if (!ctx.from || !isAdmin(ctx.from.id)) return false;

  const cancelKb = new InlineKeyboard().text("❌ Batal", "adm_cancel_state").danger();

  if (userState.state === "ADM_CLAIM_CHAT") {
    const trxId = Number(userState.payload?.trx_id);
    const targetUserId = Number(userState.payload?.target_user_id);
    const productName = String(userState.payload?.product_name || "Produk");

    const photoArr = ctx.message?.photo;
    const photoFileId = photoArr && photoArr.length > 0 ? photoArr[photoArr.length - 1].file_id : null;
    const msgText = (ctx.message?.text || ctx.message?.caption || "").trim();

    if (!msgText && !photoFileId) return true;

    const relayText =
      `👨‍💻 <b>ADMIN (#TRX-${trxId} — ${escapeHtml(productName)}):</b>\n` +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `${escapeHtml(msgText || "(Mengirim foto)")}\n\n` +
      "<i>💬 Ketik balasan atau kirim foto langsung di sini untuk membalas Admin.</i>";

    const buyerKb = new InlineKeyboard().text("🔚 Selesai Chat", "user_end_claim_chat");

    try {
      if (photoFileId) {
        await bot.api.sendPhoto(targetUserId, photoFileId, {
          caption: relayText,
          parse_mode: "HTML",
          reply_markup: buyerKb,
        });
      } else {
        await bot.api.sendMessage(targetUserId, relayText, {
          parse_mode: "HTML",
          reply_markup: buyerKb,
        });
      }

      // Pastikan state pembeli aktif menerima balasan
      await setUserState(targetUserId, "USER_CLAIM_CHAT", {
        trx_id: trxId,
        product_name: productName,
      });

      const quickKb = buildLiveChatAdminControls(trxId, targetUserId);
      await ctx.reply(`✅ <i>Terkirim ke pembeli <code>${targetUserId}</code> (#TRX-${trxId}).</i>`, {
        parse_mode: "HTML",
        reply_markup: quickKb,
      });
    } catch (err: any) {
      await ctx.reply(
        `❌ Gagal mengirim pesan ke pembeli (<code>${targetUserId}</code>): <code>${escapeHtml(err?.message || String(err))}</code>`,
        { parse_mode: "HTML" }
      );
    }
    return true;
  }

  if (userState.state === "ADM_CLAIM_REFUND_AMT") {
    const trxId = Number(userState.payload?.trx_id);
    const targetUserId = Number(userState.payload?.target_user_id);
    const productName = String(userState.payload?.product_name || "Produk");

    const raw = (ctx.message?.text || "").trim();
    const tokens = raw.split(/\s+/);
    const amount = Number((tokens[0] || "").replace(/[^\d]/g, ""));
    const note = tokens.slice(1).join(" ");

    if (!Number.isSafeInteger(amount) || amount <= 0) {
      await ctx.reply(
        "⚠️ Masukkan nominal saldo valid > 0 (contoh: <code>2500</code> atau <code>2500 Refund 1 cookie</code>).",
        { parse_mode: "HTML", reply_markup: cancelKb }
      );
      return true;
    }

    const ok = await executeClaimRefundBalance(bot, ctx, {
      trxId,
      targetUserId,
      productName,
      amount,
      note,
    });
    if (ok) {
      await clearUserState(ctx.from.id);
    }
    return true;
  }

  if (userState.state === "ADM_CLAIM_STOCK_QTY") {
    const trxId = Number(userState.payload?.trx_id);
    const targetUserId = Number(userState.payload?.target_user_id);
    const productId = Number(userState.payload?.product_id);
    const productName = String(userState.payload?.product_name || "Produk");

    const text = (ctx.message?.text || "").trim();
    const qty = Number(text.replace(/[^\d]/g, ""));
    if (!Number.isSafeInteger(qty) || qty <= 0) {
      await ctx.reply("⚠️ Masukkan angka jumlah stok yang ingin diambil (contoh: <code>2</code>).", {
        parse_mode: "HTML",
        reply_markup: cancelKb,
      });
      return true;
    }

    const ok = await fulfillWarrantyFromStock(bot, ctx, {
      trxId,
      targetUserId,
      productId,
      productName,
      qty,
    });
    if (ok) {
      await clearUserState(ctx.from.id);
    }
    return true;
  }

  if (userState.state === "ADM_CLAIM_SEND") {
    const trxId = Number(userState.payload?.trx_id);
    const targetUserId = Number(userState.payload?.target_user_id);
    const productName = String(userState.payload?.product_name || "Produk");

    let rawContent = (ctx.message?.text || "").trim();
    const doc = ctx.message?.document;

    if (doc) {
      try {
        rawContent = await downloadTelegramTextFile(doc.file_id, bot);
      } catch (err: any) {
        await ctx.reply(`❌ Gagal membaca file: ${escapeHtml(err.message)}`, {
          parse_mode: "HTML",
          reply_markup: cancelKb,
        });
        return true;
      }
    }

    if (!rawContent.trim()) {
      await ctx.reply(
        "⚠️ Silakan kirim <b>teks cookie/akun pengganti</b> (1 baris = 1 item) atau upload file <b>.txt</b>.",
        { parse_mode: "HTML", reply_markup: cancelKb }
      );
      return true;
    }

    void ctx.replyWithChatAction("typing").catch(() => {});
    const enrich = await enrichCookieStockLines(rawContent.split(/\r?\n/), {
      concurrency: 6,
      timeoutMs: 6500,
      maxTotalMs: 42000,
      skipDead: true,
    });
    const formattedLines = enrich.formattedLines;
    if (formattedLines.length === 0) {
      await ctx.reply(
        enrich.skippedDead.length > 0
          ? `⚠️ Pengganti batal dikirim karena semua (${enrich.skippedDead.length}) cookie terdeteksi <b>Mati / Banned F02</b>.${summarizeEnrichResult(enrich)}`
          : "⚠️ Isi pengganti kosong. Kirim teks atau file .txt yang valid.",
        { parse_mode: "HTML", reply_markup: cancelKb }
      );
      return true;
    }

    const fileContent = formattedLines.join("\n");
    const fileBuffer = Buffer.from(fileContent, "utf-8");
    const safeProd = productName.replace(/[^a-zA-Z0-9_-]+/g, "_");
    const fileName = `Garansi_${safeProd}_TRX${trxId}.txt`;
    const buyerAccountSummary = buildBuyerAccountSummaryHtml(formattedLines, 5);

    const buyerKb = new InlineKeyboard()
      .text("🛍️ Beli Lagi", "menu_katalog").primary()
      .text("🏠 Menu Utama", "menu_start");

    try {
      void bot.api.sendChatAction(targetUserId, "upload_document").catch(() => {});
      await bot.api.sendDocument(targetUserId, new InputFile(fileBuffer, fileName), {
        caption:
          `🛡️ <b>CLAIM GARANSI DISETUJUI — #TRX-${trxId}</b>\n` +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          `📦 <b>Produk:</b> ${escapeHtml(productName)}\n` +
          `🔢 <b>Jumlah Pengganti:</b> ${formattedLines.length} item\n` +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          buyerAccountSummary +
          "✅ Berkas pengganti garansi terlampir pada file <b>.txt</b> di atas. Terima kasih telah berbelanja!",
        parse_mode: "HTML",
        reply_markup: buyerKb,
      });
    } catch (err: any) {
      await ctx.reply(
        `❌ Gagal mengirim file ke pembeli (<code>${targetUserId}</code>): <code>${escapeHtml(err?.message || String(err))}</code>`,
        { parse_mode: "HTML", reply_markup: cancelKb }
      );
      return true;
    }

    await clearUserState(ctx.from.id);
    await clearUserState(targetUserId);

    const adminDoneKb = new InlineKeyboard().text("⚙️ Panel Admin", "adm_panel").primary();
    await ctx.reply(
      "✅ <b>PENGGANTI GARANSI BERHASIL DIKIRIM!</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `🆔 <b>Invoice:</b> #TRX-${trxId}\n` +
        `👤 <b>ID Pembeli:</b> <code>${targetUserId}</code>\n` +
        `📦 <b>Produk:</b> ${escapeHtml(productName)}\n` +
        `📄 <b>Dikirim:</b> ${formattedLines.length} item (${escapeHtml(fileName)})` +
        summarizeEnrichResult(enrich),
      { parse_mode: "HTML", reply_markup: adminDoneKb }
    );
    return true;
  }

  if (userState.state === "ADM_CLAIM_REJECT") {
    const trxId = Number(userState.payload?.trx_id);
    const targetUserId = Number(userState.payload?.target_user_id);
    const text = (ctx.message?.text || "").trim();

    if (!text) {
      await ctx.reply("⚠️ Ketik alasan penolakan claim (atau ketik <code>-</code> untuk alasan standar).", {
        parse_mode: "HTML",
        reply_markup: cancelKb,
      });
      return true;
    }

    const reason =
      text === "-"
        ? "Pengajuan tidak memenuhi syarat ketentuan garansi. Silakan hubungi Admin untuk informasi lebih lanjut."
        : text;

    await clearUserState(ctx.from.id);

    const buyerKb = new InlineKeyboard()
      .text("🎫 Buat Tiket Bantuan", "support_new").primary()
      .row()
      .text("🏠 Menu Utama", "menu_start");

    try {
      await bot.api.sendMessage(
        targetUserId,
        `❌ <b>CLAIM GARANSI #TRX-${trxId} BELUM DAPAT DIPROSES</b>\n` +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          `📝 <b>Keterangan Admin:</b>\n${escapeHtml(reason)}`,
        { parse_mode: "HTML", reply_markup: buyerKb }
      );
    } catch {}

    const adminKb = new InlineKeyboard().text("⚙️ Panel Admin", "adm_panel").primary();
    await ctx.reply(
      `✅ Notifikasi penolakan garansi <b>#TRX-${trxId}</b> telah dikirim ke pembeli (<code>${targetUserId}</code>).`,
      { parse_mode: "HTML", reply_markup: adminKb }
    );
    return true;
  }

  return false;
}

export function registerWarrantyHandlers(bot: Bot): void {
  bot.command("garansi", async (ctx) => {
    if (!ctx.from) return;
    await Promise.all([clearUserState(ctx.from.id), showWarrantyOrderList(ctx, false)]);
  });

  bot.callbackQuery("menu_garansi", async (ctx) => {
    void ctx.answerCallbackQuery().catch(() => {});
    await Promise.all([clearUserState(ctx.from.id), showWarrantyOrderList(ctx, true)]);
  });

  bot.callbackQuery(/^claim_trx_(\d+)$/, async (ctx) => {
    const trxId = Number(ctx.match[1]);

    const { data: trx } = await supabase
      .from("transactions")
      .select("id, user_id, quantity, amount, status, products(name)")
      .eq("id", trxId)
      .maybeSingle();

    if (!trx || Number(trx.user_id) !== ctx.from.id) {
      return ctx.answerCallbackQuery({ text: "Transaksi tidak ditemukan.", show_alert: true });
    }

    if (trx.status !== "SELESAI") {
      return ctx.answerCallbackQuery({
        text: "Claim garansi hanya tersedia untuk pesanan yang sudah selesai.",
        show_alert: true,
      });
    }

    try {
      await ctx.answerCallbackQuery();
    } catch {}

    const productName = (trx as any).products?.name || "Produk";
    const quantity = Number(trx.quantity || 1);

    await setUserState(ctx.from.id, "AWAITING_CLAIM_REASON", {
      trx_id: trx.id,
      product_name: productName,
      quantity,
    });

    const kb = new InlineKeyboard().text("❌ Batal", "cancel_state").danger();
    const msg =
      `🛡️ <b>FORM CLAIM GARANSI #TRX-${trx.id}</b>\n` +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `📦 <b>Produk:</b> ${escapeHtml(productName)} × ${quantity}\n` +
      `💵 <b>Total:</b> ${formatRupiah(Number(trx.amount))}\n` +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      "Silakan kirim <b>keterangan kendala</b> (misal jumlah cookie yang tidak valid & UID-nya).\n\n" +
      "💡 <i>Anda juga boleh langsung mengirim <b>foto screenshot bukti</b> beserta keterangan di caption-nya!</i>";

    // Pesan asal bisa berupa dokumen (.txt), jadi gunakan fallback reply jika editMessageText gagal
    try {
      await ctx.editMessageText(msg, { parse_mode: "HTML", reply_markup: kb });
    } catch {
      await ctx.reply(msg, { parse_mode: "HTML", reply_markup: kb });
    }
  });

  bot.callbackQuery("user_end_claim_chat", async (ctx) => {
    try {
      await ctx.answerCallbackQuery({ text: "Sesi chat ditutup." });
    } catch {}
    await clearUserState(ctx.from.id);
    const kb = new InlineKeyboard().text("🏠 Menu Utama", "menu_start").primary();
    await ctx.reply("✅ <b>Sesi live chat dengan Admin telah diakhiri.</b>", {
      parse_mode: "HTML",
      reply_markup: kb,
    });
  });

  bot.callbackQuery(/^adm_claim_chat_(\d+)_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    }
    try {
      await ctx.answerCallbackQuery({ text: "💬 Mode Live Chat aktif!" });
    } catch {}

    const trxId = Number(ctx.match[1]);
    const targetUserId = Number(ctx.match[2]);

    const { data: trx } = await supabase
      .from("transactions")
      .select("user_name, username, products(name)")
      .eq("id", trxId)
      .maybeSingle();

    const productName = (trx as any)?.products?.name || "Produk";
    const buyerName = trx?.user_name || "Pembeli";

    await setUserState(ctx.from.id, "ADM_CLAIM_CHAT", {
      trx_id: trxId,
      target_user_id: targetUserId,
      product_name: productName,
    });

    await setUserState(targetUserId, "USER_CLAIM_CHAT", {
      trx_id: trxId,
      product_name: productName,
    });

    try {
      const buyerKb = new InlineKeyboard().text("🔚 Selesai Chat", "user_end_claim_chat");
      await bot.api.sendMessage(
        targetUserId,
        `💬 <b>ADMIN TERHUBUNG UNTUK CLAIM #TRX-${trxId}</b>\n` +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          `📦 <b>Produk:</b> ${escapeHtml(productName)}\n\n` +
          "Anda sekarang dapat <b>langsung membalas (teks atau foto screenshot)</b> di chat bot ini untuk berkomunikasi dengan Admin.",
        { parse_mode: "HTML", reply_markup: buyerKb }
      );
    } catch {}

    const controlKb = buildLiveChatAdminControls(trxId, targetUserId);
    await ctx.reply(
      `💬 <b>LIVE CHAT AKTIF — #TRX-${trxId}</b>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `👤 <b>Pembeli:</b> ${escapeHtml(buyerName)} (<code>${targetUserId}</code>)\n` +
        `📦 <b>Produk:</b> ${escapeHtml(productName)}\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Ketik pesan atau kirim foto di sini — otomatis langsung diteruskan ke pembeli!\n" +
        "<i>Gunakan tombol di bawah kapan saja untuk ambil stok, tambah/refund saldo, atau akhiri chat.</i>",
      { parse_mode: "HTML", reply_markup: controlKb }
    );
  });

  bot.callbackQuery(/^adm_claim_endchat_(\d+)_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    }
    try {
      await ctx.answerCallbackQuery({ text: "Live Chat diakhiri." });
    } catch {}

    const trxId = Number(ctx.match[1]);
    const targetUserId = Number(ctx.match[2]);

    await clearUserState(ctx.from.id);
    await clearUserState(targetUserId);

    try {
      const buyerKb = new InlineKeyboard().text("🏠 Menu Utama", "menu_start").primary();
      await bot.api.sendMessage(
        targetUserId,
        `✅ <b>Sesi Live Chat Claim Garansi #TRX-${trxId} telah ditutup oleh Admin.</b>\nTerima kasih!`,
        { parse_mode: "HTML", reply_markup: buyerKb }
      );
    } catch {}

    const adminKb = new InlineKeyboard().text("⚙️ Panel Admin", "adm_panel").primary();
    await ctx.reply(
      `🔚 <b>Sesi Live Chat #TRX-${trxId} dengan <code>${targetUserId}</code> telah diakhiri.</b>`,
      { parse_mode: "HTML", reply_markup: adminKb }
    );
  });

  bot.callbackQuery(/^adm_claim_refund_(\d+)_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    }
    try {
      await ctx.answerCallbackQuery();
    } catch {}

    const trxId = Number(ctx.match[1]);
    const targetUserId = Number(ctx.match[2]);

    const { data: trx } = await supabase
      .from("transactions")
      .select("amount, quantity, products(name)")
      .eq("id", trxId)
      .maybeSingle();

    const productName = (trx as any)?.products?.name || "Produk";
    const trxAmount = Number(trx?.amount || 0);
    const qty = Math.max(1, Number(trx?.quantity || 1));
    const perItemAmount = qty > 1 ? Math.round(trxAmount / qty) : 0;

    await setUserState(ctx.from.id, "ADM_CLAIM_REFUND_AMT", {
      trx_id: trxId,
      target_user_id: targetUserId,
      product_name: productName,
    });

    const kb = new InlineKeyboard();
    if (trxAmount > 0) {
      kb.text(`💰 Refund Penuh (${formatRupiah(trxAmount)})`, `adm_claim_refund_exec_${trxId}_${targetUserId}_${trxAmount}`)
        .success()
        .row();
    }
    if (perItemAmount > 0 && perItemAmount !== trxAmount) {
      kb.text(`💵 Refund 1 Item (${formatRupiah(perItemAmount)})`, `adm_claim_refund_exec_${trxId}_${targetUserId}_${perItemAmount}`)
        .primary()
        .row();
    }
    kb.text("💬 Kembali ke Live Chat", `adm_claim_chat_${trxId}_${targetUserId}`).primary()
      .row()
      .text("❌ Batal", "adm_cancel_state").danger();

    await ctx.reply(
      `💳 <b>REFUND / TAMBAH SALDO GARANSI — #TRX-${trxId}</b>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `👤 <b>ID Pembeli:</b> <code>${targetUserId}</code>\n` +
        `📦 <b>Produk:</b> ${escapeHtml(productName)} × ${qty}\n` +
        `🧾 <b>Total Order Awal:</b> ${formatRupiah(trxAmount)}\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Klik tombol cepat di bawah, atau <b>ketik nominal bebas</b> (contoh: <code>2500</code> atau <code>5000 Kompensasi</code>):",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^adm_claim_refund_exec_(\d+)_(\d+)_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    }
    const trxId = Number(ctx.match[1]);
    const targetUserId = Number(ctx.match[2]);
    const amount = Number(ctx.match[3]);

    try {
      await ctx.answerCallbackQuery({ text: "⚡ Menambahkan saldo..." });
    } catch {}

    const { data: trx } = await supabase
      .from("transactions")
      .select("products(name)")
      .eq("id", trxId)
      .maybeSingle();
    const productName = (trx as any)?.products?.name || "Produk";

    await clearUserState(ctx.from.id);
    try {
      await ctx.deleteMessage();
    } catch {}

    await executeClaimRefundBalance(bot, ctx, {
      trxId,
      targetUserId,
      productName,
      amount,
    });
  });

  bot.callbackQuery(/^adm_claim_stock_(\d+)_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    }

    const trxId = Number(ctx.match[1]);
    const targetUserId = Number(ctx.match[2]);

    const { data: trx } = await supabase
      .from("transactions")
      .select("id, product_id, quantity")
      .eq("id", trxId)
      .maybeSingle();

    if (!trx || !trx.product_id) {
      return ctx.answerCallbackQuery({ text: "Data transaksi tidak ditemukan.", show_alert: true });
    }

    const product = await getProductById(Number(trx.product_id));
    if (!product) {
      return ctx.answerCallbackQuery({ text: "Produk terkait tidak ditemukan.", show_alert: true });
    }

    if (product.delivery_type !== "AUTO_TXT") {
      return ctx.answerCallbackQuery({
        text: "Produk ini bertipe MANUAL (tidak punya stok .txt). Gunakan Kirim Manual.",
        show_alert: true,
      });
    }

    const currentStock = await syncProductStock(product.id);
    if (currentStock <= 0) {
      try {
        await ctx.answerCallbackQuery({ text: "Stok produk ini sedang habis!", show_alert: true });
      } catch {}
      const kb = new InlineKeyboard()
        .text("📤 Kirim Pengganti Manual (.txt / Cookie)", `adm_claim_send_${trxId}_${targetUserId}`).primary();
      await ctx.reply(
        `⚠️ Stok otomatis untuk <b>${escapeHtml(product.name)}</b> sedang <b>0 (HABIS)</b>.\nAnda tetap bisa mengirim pengganti secara manual:`,
        { parse_mode: "HTML", reply_markup: kb }
      );
      return;
    }

    try {
      await ctx.answerCallbackQuery();
    } catch {}

    const boughtQty = Math.max(1, Number(trx.quantity || 1));
    await setUserState(ctx.from.id, "ADM_CLAIM_STOCK_QTY", {
      trx_id: trxId,
      target_user_id: targetUserId,
      product_id: product.id,
      product_name: product.name,
    });

    const quickChoices = Array.from(new Set([1, 2, 3, 5, boughtQty]))
      .filter((n) => n >= 1 && n <= currentStock)
      .sort((a, b) => a - b)
      .slice(0, 6);

    const kb = new InlineKeyboard();
    for (let i = 0; i < quickChoices.length; i++) {
      const q = quickChoices[i];
      const label = q === boughtQty && boughtQty > 1 ? `Ambil ${q} (Semua)` : `Ambil ${q}`;
      kb.text(label, `adm_claim_stock_exec_${trxId}_${targetUserId}_${q}`).success();
      if (i % 2 === 1) kb.row();
    }
    if (quickChoices.length % 2 === 1) kb.row();
    kb.text("📤 Kirim Manual Saja", `adm_claim_send_${trxId}_${targetUserId}`).primary()
      .row()
      .text("❌ Batal", "adm_cancel_state").danger();

    await ctx.reply(
      `📦 <b>AMBIL PENGGANTI DARI STOK — #TRX-${trxId}</b>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `👤 <b>ID Pembeli:</b> <code>${targetUserId}</code>\n` +
        `📦 <b>Produk Terkait:</b> ${escapeHtml(product.name)} (#${product.id})\n` +
        `🛒 <b>Jumlah Dibeli Awal:</b> ${boughtQty} item\n` +
        `📊 <b>Stok Tersedia:</b> <b>${currentStock} item</b>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Pilih jumlah yang ingin diambil dari stok (atau <b>ketik angka bebas</b>, contoh: <code>4</code>):\n" +
        "<i>Stok otomatis berkurang & file .txt langsung dikirim ke pembeli!</i>",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^adm_claim_stock_exec_(\d+)_(\d+)_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    }
    const trxId = Number(ctx.match[1]);
    const targetUserId = Number(ctx.match[2]);
    const qty = Number(ctx.match[3]);

    const { data: trx } = await supabase
      .from("transactions")
      .select("product_id, products(name)")
      .eq("id", trxId)
      .maybeSingle();

    if (!trx || !trx.product_id) {
      return ctx.answerCallbackQuery({ text: "Data transaksi tidak ditemukan.", show_alert: true });
    }

    try {
      await ctx.answerCallbackQuery({ text: `⚡ Mengambil ${qty} stok & mengirim...` });
    } catch {}

    await clearUserState(ctx.from.id);
    const productName = (trx as any).products?.name || "Produk";

    try {
      await ctx.deleteMessage();
    } catch {}

    await fulfillWarrantyFromStock(bot, ctx, {
      trxId,
      targetUserId,
      productId: Number(trx.product_id),
      productName,
      qty,
    });
  });

  bot.callbackQuery(/^adm_claim_send_(\d+)_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    }
    try {
      await ctx.answerCallbackQuery();
    } catch {}

    const trxId = Number(ctx.match[1]);
    const targetUserId = Number(ctx.match[2]);

    const { data: trx } = await supabase
      .from("transactions")
      .select("products(name)")
      .eq("id", trxId)
      .maybeSingle();

    const productName = (trx as any)?.products?.name || "Produk";

    await setUserState(ctx.from.id, "ADM_CLAIM_SEND", {
      trx_id: trxId,
      target_user_id: targetUserId,
      product_name: productName,
    });

    const kb = new InlineKeyboard().text("❌ Batal", "adm_cancel_state").danger();
    await ctx.reply(
      `📤 <b>KIRIM PENGGANTI GARANSI #TRX-${trxId}</b>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `👤 <b>Tujuan ID Pembeli:</b> <code>${targetUserId}</code>\n` +
        `📦 <b>Produk:</b> ${escapeHtml(productName)}\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Kirim pengganti dengan salah satu cara:\n" +
        "1. <b>Paste teks cookie/akun langsung</b> (1 baris = 1 item, otomatis muncul <code>userid | ...</code>)\n" +
        "2. <b>Upload file .txt</b> langsung ke chat ini\n\n" +
        "<i>Bot akan langsung mengemas dan mengirimkannya ke pembeli!</i>",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^adm_claim_reject_(\d+)_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    }
    try {
      await ctx.answerCallbackQuery();
    } catch {}

    const trxId = Number(ctx.match[1]);
    const targetUserId = Number(ctx.match[2]);

    await setUserState(ctx.from.id, "ADM_CLAIM_REJECT", {
      trx_id: trxId,
      target_user_id: targetUserId,
    });

    const kb = new InlineKeyboard().text("❌ Batal", "adm_cancel_state").danger();
    await ctx.reply(
      `❌ <b>TOLAK CLAIM GARANSI #TRX-${trxId}</b>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Ketik alasan penolakan untuk dikirim ke pembeli (atau ketik <code>-</code> untuk pesan standar):",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });
}
