import { Bot, Context, InlineKeyboard } from "grammy";
import { ADMIN_ID, escapeHtml, formatRupiah, isAdmin } from "./config.js";
import {
  adminAddUserBalance,
  clearUserState,
  ensureUser,
  setUserState,
  supabase,
  UserState,
} from "./supabase.js";

function buildAdminTicketControls(ticketCode: string, buyerId: number): InlineKeyboard {
  return new InlineKeyboard()
    .text("💬 Balas / Live Chat di Bot", `adm_sup_chat_${ticketCode}_${buyerId}`).primary()
    .row()
    .text("💳 Tambah Saldo User", `adm_sup_addbal_${ticketCode}_${buyerId}`).success()
    .text("🔍 Cek Data User", `adm_sup_cek_${buyerId}`)
    .row()
    .text("🔚 Tutup Tiket", `adm_sup_close_${ticketCode}_${buyerId}`).danger();
}

export async function handleBuyerSupportInput(
  bot: Bot,
  ctx: Context,
  userState: UserState
): Promise<boolean> {
  if (!ctx.from) return false;

  const photoArr = ctx.message?.photo;
  const photoFileId = photoArr && photoArr.length > 0 ? photoArr[photoArr.length - 1].file_id : null;
  const msgText = (ctx.message?.text || ctx.message?.caption || "").trim();

  // 1. Pembeli mengirim pesan pertama untuk membuka tiket baru
  if (userState.state === "AWAITING_SUPPORT_MSG") {
    if (!msgText && !photoFileId) {
      const cancelKb = new InlineKeyboard().text("❌ Batal", "cancel_state").danger();
      await ctx.reply(
        "⚠️ Silakan ketik pesan / pertanyaan Anda (atau kirim foto screenshot beserta keterangannya).",
        { reply_markup: cancelKb }
      );
      return true;
    }

    await ensureUser(ctx.from);
    await clearUserState(ctx.from.id);

    const ticketCode = `TKT${Date.now().toString().slice(-5)}`;
    const buyerName = ctx.from.first_name || "User";
    const buyerUsername = ctx.from.username ? `@${ctx.from.username}` : "-";

    const adminText =
      `🎫 <b>TIKET BANTUAN BARU #${ticketCode}</b>\n` +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `👤 <b>Pembeli:</b> ${escapeHtml(buyerName)} (${escapeHtml(buyerUsername)})\n` +
      `🆔 <b>ID Telegram:</b> <code>${ctx.from.id}</code>\n` +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `📝 <b>Pesan Pembeli:</b>\n${escapeHtml(msgText || "(Melampirkan foto)")}`;

    const adminKb = buildAdminTicketControls(ticketCode, ctx.from.id);

    try {
      if (photoFileId) {
        await bot.api.sendPhoto(ADMIN_ID, photoFileId, {
          caption: adminText,
          parse_mode: "HTML",
          reply_markup: adminKb,
        });
      } else {
        await bot.api.sendMessage(ADMIN_ID, adminText, {
          parse_mode: "HTML",
          reply_markup: adminKb,
        });
      }
    } catch (err) {
      console.error("Gagal kirim tiket bantuan ke admin:", err);
    }

    const buyerKb = new InlineKeyboard().text("🏠 Menu Utama", "menu_start").primary();
    await ctx.reply(
      `✅ <b>TIKET BANTUAN #${ticketCode} TERKIRIM!</b>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Pesan Anda sudah diterima oleh tim Admin.\n" +
        "Mohon tunggu sebentar — balasan Admin akan langsung muncul otomatis di chat bot ini!",
      { parse_mode: "HTML", reply_markup: buyerKb }
    );
    return true;
  }

  // 2. Pembeli membalas di dalam sesi Live Chat tiket
  if (userState.state === "USER_SUPPORT_CHAT") {
    if (!msgText && !photoFileId) return true;

    const ticketCode = String(userState.payload?.ticket_code || "TKT");
    const buyerName = ctx.from.first_name || "User";
    const buyerUsername = ctx.from.username ? `@${ctx.from.username}` : "-";

    const adminText =
      `💬 <b>BALASAN TIKET #${escapeHtml(ticketCode)}</b>\n` +
      `👤 ${escapeHtml(buyerName)} (${escapeHtml(buyerUsername)} | <code>${ctx.from.id}</code>)\n` +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `${escapeHtml(msgText || "(Mengirim foto)")}`;

    const adminKb = buildAdminTicketControls(ticketCode, ctx.from.id);

    try {
      if (photoFileId) {
        await bot.api.sendPhoto(ADMIN_ID, photoFileId, {
          caption: adminText,
          parse_mode: "HTML",
          reply_markup: adminKb,
        });
      } else {
        await bot.api.sendMessage(ADMIN_ID, adminText, {
          parse_mode: "HTML",
          reply_markup: adminKb,
        });
      }
      await ctx.reply("✅ <i>Balasan Anda diteruskan ke Admin.</i>", { parse_mode: "HTML" });
    } catch (err) {
      console.error("Relay support buyer chat error:", err);
    }
    return true;
  }

  return false;
}

export async function handleAdminSupportInput(
  bot: Bot,
  ctx: Context,
  userState: UserState
): Promise<boolean> {
  if (!ctx.from || !isAdmin(ctx.from.id)) return false;

  const cancelKb = new InlineKeyboard().text("❌ Batal", "adm_cancel_state").danger();

  // 1. Admin membalas pesan di dalam Live Chat tiket (100% anonim bagi pembeli!)
  if (userState.state === "ADM_SUPPORT_CHAT") {
    const ticketCode = String(userState.payload?.ticket_code || "TKT");
    const targetUserId = Number(userState.payload?.target_user_id);

    const photoArr = ctx.message?.photo;
    const photoFileId = photoArr && photoArr.length > 0 ? photoArr[photoArr.length - 1].file_id : null;
    const msgText = (ctx.message?.text || ctx.message?.caption || "").trim();

    if (!msgText && !photoFileId) return true;

    const relayText =
      `👨‍💻 <b>ADMIN BANTUAN (#${escapeHtml(ticketCode)}):</b>\n` +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `${escapeHtml(msgText || "(Mengirim foto)")}\n\n` +
      "<i>💬 Ketik balasan atau kirim foto langsung di sini untuk membalas Admin.</i>";

    const buyerKb = new InlineKeyboard().text("🔚 Selesai Tiket", "user_end_support_chat");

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

      await setUserState(targetUserId, "USER_SUPPORT_CHAT", { ticket_code: ticketCode });

      const quickKb = buildAdminTicketControls(ticketCode, targetUserId);
      await ctx.reply(`✅ <i>Balasan tiket #${escapeHtml(ticketCode)} terkirim ke <code>${targetUserId}</code>.</i>`, {
        parse_mode: "HTML",
        reply_markup: quickKb,
      });
    } catch (err: any) {
      await ctx.reply(
        `❌ Gagal mengirim pesan ke user <code>${targetUserId}</code>: <code>${escapeHtml(err?.message || String(err))}</code>`,
        { parse_mode: "HTML" }
      );
    }
    return true;
  }

  // 2. Admin menambah saldo user langsung dari tiket bantuan
  if (userState.state === "ADM_SUPPORT_ADDBAL") {
    const ticketCode = String(userState.payload?.ticket_code || "TKT");
    const targetUserId = Number(userState.payload?.target_user_id);
    const raw = (ctx.message?.text || "").trim();
    const tokens = raw.split(/\s+/);
    const amount = Number((tokens[0] || "").replace(/[^\d]/g, ""));
    const note = tokens.slice(1).join(" ") || `Penambahan saldo via Tiket #${ticketCode}`;

    if (!Number.isSafeInteger(amount) || amount <= 0) {
      await ctx.reply(
        "⚠️ Masukkan nominal angka > 0 (contoh: <code>15000</code> atau <code>15000 Refund topup</code>).",
        { parse_mode: "HTML", reply_markup: cancelKb }
      );
      return true;
    }

    const invoice = `TKT-${ticketCode}-${targetUserId}-${Date.now()}`;
    let newBalance: number;
    try {
      newBalance = await adminAddUserBalance(targetUserId, amount, "ADMIN_MANUAL", note, invoice);
    } catch (err: any) {
      await ctx.reply(
        `❌ Gagal menambah saldo: <code>${escapeHtml(err?.message || String(err))}</code>`,
        { parse_mode: "HTML", reply_markup: cancelKb }
      );
      return true;
    }

    // Kembalikan state Admin ke mode chat tiket ini agar komunikasi tetap mulus
    await setUserState(ctx.from.id, "ADM_SUPPORT_CHAT", {
      ticket_code: ticketCode,
      target_user_id: targetUserId,
    });

    try {
      const buyerKb = new InlineKeyboard().text("🛍️ Beli Produk", "menu_katalog").primary();
      await bot.api.sendMessage(
        targetUserId,
        `🎉 <b>SALDO DITAMBAHKAN OLEH ADMIN (#${escapeHtml(ticketCode)})!</b>\n` +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          `➕ <b>Nominal:</b> ${formatRupiah(amount)}\n` +
          `📝 <b>Catatan:</b> ${escapeHtml(note)}\n` +
          `💰 <b>Saldo Anda Sekarang:</b> <code>${formatRupiah(newBalance)}</code>\n` +
          "━━━━━━━━━━━━━━━━━━━━━━",
        { parse_mode: "HTML", reply_markup: buyerKb }
      );
    } catch {}

    const adminKb = buildAdminTicketControls(ticketCode, targetUserId);
    await ctx.reply(
      `✅ <b>Saldo <code>${targetUserId}</code> bertambah ${formatRupiah(amount)}!</b>\n` +
        `💰 Saldo baru: <code>${formatRupiah(newBalance)}</code>\n\n` +
        `<i>Mode Live Chat tiket #${escapeHtml(ticketCode)} masih aktif — ketik pesan untuk lanjut atau klik Tutup Tiket.</i>`,
      { parse_mode: "HTML", reply_markup: adminKb }
    );
    return true;
  }

  return false;
}

export function registerSupportHandlers(bot: Bot): void {
  bot.callbackQuery("support_new", async (ctx) => {
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    await setUserState(ctx.from.id, "AWAITING_SUPPORT_MSG");
    const kb = new InlineKeyboard().text("❌ Batal", "cancel_state").danger();
    const msg =
      "🎫 <b>BUAT TIKET BANTUAN ADMIN</b>\n" +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      "Silakan ketik kendala, pertanyaan, atau keperluan Anda di bawah ini.\n\n" +
      "💡 <i>Anda juga boleh langsung mengirim <b>foto screenshot bukti</b> beserta keterangan di caption-nya!</i>";
    try {
      await ctx.editMessageText(msg, { parse_mode: "HTML", reply_markup: kb });
    } catch {
      await ctx.reply(msg, { parse_mode: "HTML", reply_markup: kb });
    }
  });

  bot.callbackQuery("user_end_support_chat", async (ctx) => {
    try {
      await ctx.answerCallbackQuery({ text: "Tiket ditutup." });
    } catch {}
    await clearUserState(ctx.from.id);
    const kb = new InlineKeyboard().text("🏠 Menu Utama", "menu_start").primary();
    await ctx.reply("✅ <b>Sesi tiket bantuan telah diakhiri.</b> Terima kasih!", {
      parse_mode: "HTML",
      reply_markup: kb,
    });
  });

  bot.callbackQuery(/^adm_sup_chat_([A-Z0-9]+)_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    }
    try {
      await ctx.answerCallbackQuery({ text: "💬 Mode Live Chat tiket aktif!" });
    } catch {}

    const ticketCode = ctx.match[1];
    const targetUserId = Number(ctx.match[2]);

    await setUserState(ctx.from.id, "ADM_SUPPORT_CHAT", {
      ticket_code: ticketCode,
      target_user_id: targetUserId,
    });
    await setUserState(targetUserId, "USER_SUPPORT_CHAT", {
      ticket_code: ticketCode,
    });

    try {
      const buyerKb = new InlineKeyboard().text("🔚 Selesai Tiket", "user_end_support_chat");
      await bot.api.sendMessage(
        targetUserId,
        `💬 <b>ADMIN TERHUBUNG PADA TIKET #${escapeHtml(ticketCode)}</b>\n` +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          "Silakan ketik pesan atau kirim foto langsung di chat bot ini untuk berkomunikasi dengan Admin.",
        { parse_mode: "HTML", reply_markup: buyerKb }
      );
    } catch {}

    const kb = buildAdminTicketControls(ticketCode, targetUserId);
    await ctx.reply(
      `💬 <b>LIVE CHAT TIKET #${escapeHtml(ticketCode)} AKTIF</b>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `👤 <b>ID Pembeli:</b> <code>${targetUserId}</code>\n` +
        "Ketik pesan atau kirim foto di sini — otomatis terkirim ke pembeli secara anonim!\n" +
        "<i>Klik 🔚 Tutup Tiket jika percakapan sudah selesai.</i>",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^adm_sup_addbal_([A-Z0-9]+)_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    }
    try {
      await ctx.answerCallbackQuery();
    } catch {}

    const ticketCode = ctx.match[1];
    const targetUserId = Number(ctx.match[2]);

    await setUserState(ctx.from.id, "ADM_SUPPORT_ADDBAL", {
      ticket_code: ticketCode,
      target_user_id: targetUserId,
    });

    const kb = new InlineKeyboard()
      .text("💬 Kembali ke Chat Tiket", `adm_sup_chat_${ticketCode}_${targetUserId}`).primary()
      .row()
      .text("❌ Batal", "adm_cancel_state").danger();

    await ctx.reply(
      `💳 <b>TAMBAH SALDO DARI TIKET #${escapeHtml(ticketCode)}</b>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `🆔 <b>ID Pembeli:</b> <code>${targetUserId}</code>\n` +
        "Ketik nominal & catatan opsional (contoh: <code>15000 Refund topup</code>):",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^adm_sup_cek_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    }
    try {
      await ctx.answerCallbackQuery();
    } catch {}

    const uid = Number(ctx.match[1]);
    const [uRes, tRes] = await Promise.all([
      supabase.from("users").select("user_id, username, first_name, balance").eq("user_id", uid).maybeSingle(),
      supabase
        .from("transactions")
        .select("id, quantity, amount, status, products(name)")
        .eq("user_id", uid)
        .order("id", { ascending: false })
        .limit(3),
    ]);

    const u = uRes.data;
    const recent = (tRes.data || []) as any[];
    const recentText =
      recent.length > 0
        ? recent
            .map(
              (t) =>
                `• <b>#TRX-${t.id}</b> ${escapeHtml(t.products?.name || "Produk")} × ${t.quantity || 1} (${formatRupiah(Number(t.amount))}) — <i>${escapeHtml(t.status)}</i>`
            )
            .join("\n")
        : "<i>Belum ada transaksi.</i>";

    await ctx.reply(
      `🔍 <b>INFO USER <code>${uid}</code></b>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `📛 <b>Nama:</b> ${escapeHtml(u?.first_name || "User")}\n` +
        `🔗 <b>Username:</b> ${u?.username ? `@${escapeHtml(u.username)}` : "-"}\n` +
        `💰 <b>Saldo:</b> <code>${formatRupiah(Number(u?.balance || 0))}</code>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `📜 <b>3 Transaksi Terakhir:</b>\n${recentText}`,
      { parse_mode: "HTML" }
    );
  });

  bot.callbackQuery(/^adm_sup_close_([A-Z0-9]+)_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    }
    try {
      await ctx.answerCallbackQuery({ text: "Tiket ditutup." });
    } catch {}

    const ticketCode = ctx.match[1];
    const targetUserId = Number(ctx.match[2]);

    await clearUserState(ctx.from.id);
    await clearUserState(targetUserId);

    try {
      const buyerKb = new InlineKeyboard().text("🏠 Menu Utama", "menu_start").primary();
      await bot.api.sendMessage(
        targetUserId,
        `✅ <b>Tiket Bantuan #${escapeHtml(ticketCode)} telah ditutup oleh Admin.</b>\nJika butuh bantuan lagi, silakan buat tiket baru lewat menu Bantuan.`,
        { parse_mode: "HTML", reply_markup: buyerKb }
      );
    } catch {}

    const adminKb = new InlineKeyboard().text("⚙️ Panel Admin", "adm_panel").primary();
    await ctx.reply(
      `🔚 <b>Tiket #${escapeHtml(ticketCode)} (User <code>${targetUserId}</code>) telah ditutup.</b>`,
      { parse_mode: "HTML", reply_markup: adminKb }
    );
  });
}
