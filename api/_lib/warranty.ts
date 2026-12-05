import { Bot, Context, InlineKeyboard, InputFile } from "grammy";
import { ADMIN_ID, ADMIN_URL, ADMIN_USERNAME, escapeHtml, formatRupiah, isAdmin } from "./config.js";
import { formatCookieStockLines, summarizeUserIds } from "./cookieFormat.js";
import { downloadTelegramTextFile } from "./admin.js";
import { clearUserState, setUserState, supabase, UserState } from "./supabase.js";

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
  if (!ctx.from || userState.state !== "AWAITING_CLAIM_REASON") return false;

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
    .text("📤 Kirim Pengganti (.txt / Cookie)", `adm_claim_send_${trxId}_${ctx.from.id}`).success()
    .row()
    .text("❌ Tolak Claim", `adm_claim_reject_${trxId}_${ctx.from.id}`).danger();

  if (ctx.from.username) {
    adminKb.row().url(`💬 Chat Pembeli (@${ctx.from.username})`, `https://t.me/${ctx.from.username}`).primary();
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
    .url(`💬 Chat Admin (@${ADMIN_USERNAME})`, ADMIN_URL).primary()
    .row()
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

    const { formattedLines, extractedUserIds } = formatCookieStockLines(rawContent.split(/\r?\n/));
    if (formattedLines.length === 0) {
      await ctx.reply("⚠️ Isi pengganti kosong. Kirim teks atau file .txt yang valid.", {
        reply_markup: cancelKb,
      });
      return true;
    }

    const fileContent = formattedLines.join("\n");
    const fileBuffer = Buffer.from(fileContent, "utf-8");
    const safeProd = productName.replace(/[^a-zA-Z0-9_-]+/g, "_");
    const fileName = `Garansi_${safeProd}_TRX${trxId}.txt`;

    const buyerKb = new InlineKeyboard()
      .text("🛍️ Beli Lagi", "menu_katalog").primary()
      .text("🏠 Menu Utama", "menu_start");

    try {
      await bot.api.sendDocument(targetUserId, new InputFile(fileBuffer, fileName), {
        caption:
          `🛡️ <b>CLAIM GARANSI DISETUJUI — #TRX-${trxId}</b>\n` +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          `📦 <b>Produk:</b> ${escapeHtml(productName)}\n` +
          `🔢 <b>Jumlah Pengganti:</b> ${formattedLines.length} item\n` +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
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

    const adminDoneKb = new InlineKeyboard().text("⚙️ Panel Admin", "adm_panel").primary();
    await ctx.reply(
      "✅ <b>PENGGANTI GARANSI BERHASIL DIKIRIM!</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `🆔 <b>Invoice:</b> #TRX-${trxId}\n` +
        `👤 <b>ID Pembeli:</b> <code>${targetUserId}</code>\n` +
        `📦 <b>Produk:</b> ${escapeHtml(productName)}\n` +
        `📄 <b>Dikirim:</b> ${formattedLines.length} item (${escapeHtml(fileName)})` +
        summarizeUserIds(extractedUserIds),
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
      .url(`💬 Hubungi Admin (@${ADMIN_USERNAME})`, ADMIN_URL).primary()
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
    await clearUserState(ctx.from.id);
    await showWarrantyOrderList(ctx, false);
  });

  bot.callbackQuery("menu_garansi", async (ctx) => {
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    await clearUserState(ctx.from.id);
    await showWarrantyOrderList(ctx, true);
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
