import { Bot, Context, InlineKeyboard, InputFile } from "grammy";
import QRCode from "qrcode";
import {
  ADMIN_ID,
  escapeHtml,
  formatRupiah,
  formatWib,
  MAX_SIBAGI_AMOUNT,
  MIN_SIBAGI_AMOUNT,
} from "./config.js";
import { createSibagiPayment, evaluateSibagiStatus, getSibagiPaymentStatus } from "./sibagi.js";
import { checkQrisCreationAllowed } from "./qrisGuard.js";
import {
  clearUserState,
  confirmTopupAndCredit,
  ensureUser,
  setUserState,
  supabase,
} from "./supabase.js";

const PRESET_AMOUNTS = [5000, 10000, 20000, 50000, 100000];

export function buildTopupMenuKeyboard(): InlineKeyboard {
  const kb = new InlineKeyboard();
  kb.text("Rp 5.000", "topup_nom_5000").primary()
    .text("Rp 10.000", "topup_nom_10000").primary()
    .row()
    .text("Rp 20.000", "topup_nom_20000").primary()
    .text("Rp 50.000", "topup_nom_50000").primary()
    .row()
    .text("Rp 100.000", "topup_nom_100000").primary()
    .text("✏️ Nominal Lain", "topup_custom").primary()
    .row()
    .text("📜 Riwayat Topup", "menu_riwayat_topup")
    .text("🔙 Kembali ke Menu", "menu_start");
  return kb;
}

export async function showTopupMenu(ctx: Context, edit = false): Promise<void> {
  if (!ctx.from) return;
  const user = await ensureUser(ctx.from);
  const text =
    "💰 <b>TOPUP SALDO VIA QRIS</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `💳 <b>Saldo Anda Saat Ini:</b> <code>${formatRupiah(user.balance)}</code>\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    "Pilih nominal topup di bawah ini, atau tekan <b>✏️ Nominal Lain</b> untuk mengetik nominal bebas (Rp 1.000 – Rp 1.000.000).\n\n" +
    "💡 <i>Shortcut cepat:</i> ketik <code>/topup 15000</code>";

  if (edit) {
    try {
      await ctx.editMessageText(text, {
        parse_mode: "HTML",
        reply_markup: buildTopupMenuKeyboard(),
      });
      return;
    } catch {}
  }

  await ctx.reply(text, {
    parse_mode: "HTML",
    reply_markup: buildTopupMenuKeyboard(),
  });
}

export async function createAndSendTopupInvoice(ctx: Context, amount: number): Promise<boolean> {
  if (!ctx.from) return false;
  if (!Number.isSafeInteger(amount) || amount < MIN_SIBAGI_AMOUNT || amount > MAX_SIBAGI_AMOUNT) {
    await ctx.reply(
      `⚠️ Nominal topup harus antara <b>${formatRupiah(MIN_SIBAGI_AMOUNT)}</b> sampai <b>${formatRupiah(MAX_SIBAGI_AMOUNT)}</b>.`,
      { parse_mode: "HTML" }
    );
    return false;
  }

  const allowed = await checkQrisCreationAllowed(ctx, ctx.from.id);
  if (!allowed) return false;

  const user = await ensureUser(ctx.from);
  const suffix = `${Date.now().toString().slice(-6)}${Math.floor(Math.random() * 90 + 10)}`;
  const invoice = `TOPUP-${ctx.from.id}-${suffix}`;

  let payment;
  try {
    payment = await createSibagiPayment(amount, user.first_name || "User", invoice);
  } catch (err: any) {
    console.error("createSibagiPayment error:", err);
    await ctx.reply(
      "❌ <b>Gagal membuat tagihan QRIS.</b>\nSilakan coba beberapa saat lagi atau hubungi admin.",
      { parse_mode: "HTML" }
    );
    return false;
  }

  const { data: newTopup, error } = await supabase
    .from("topups")
    .insert({
      invoice,
      user_id: ctx.from.id,
      amount,
      total_amount: payment.totalAmount,
      payment_id: payment.paymentId,
      source: "SIBAGI_QRIS",
      status: "PENDING",
      expired_at: payment.expiredAt,
    })
    .select("*")
    .single();

  if (error || !newTopup) {
    console.error("Insert topup DB error:", error);
    await ctx.reply("❌ Gagal menyimpan data topup ke database. Silakan coba kembali.");
    return false;
  }

  const qrBuffer = await QRCode.toBuffer(payment.qrValue, { width: 400, margin: 2 });
  const fee = Math.max(0, payment.totalAmount - amount);

  const kb = new InlineKeyboard()
    .text("🔄 Cek Status", `topup_cek_${newTopup.id}`).primary()
    .text("🔴 Batalkan Topup", `topup_batal_${newTopup.id}`).danger()
    .row()
    .text("💬 Bantuan Admin", "menu_admin");

  const caption =
    `🧾 <b>INVOICE TOPUP SALDO</b>\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `🆔 <b>Invoice:</b> <code>${invoice}</code>\n` +
    `💰 <b>Saldo Masuk:</b> ${formatRupiah(amount)}\n` +
    `🏷️ <b>Biaya Layanan:</b> ${formatRupiah(fee)}\n` +
    `💵 <b>TOTAL BAYAR:</b> <code>${formatRupiah(payment.totalAmount)}</code>\n` +
    `⏳ <b>Berlaku Hingga:</b> ${formatWib(payment.expiredAt)}\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    "📌 <b>Cara Pembayaran:</b>\n" +
    "1. Scan QRIS di atas via <b>DANA, GoPay, OVO, ShopeePay, BCA, atau m-Banking</b>.\n" +
    "2. Setelah transfer berhasil, tekan tombol <b>🔄 Cek Status</b> di bawah.\n" +
    "3. Saldo otomatis langsung masuk ke akun Anda!";

  await ctx.replyWithPhoto(new InputFile(qrBuffer, `${invoice}.png`), {
    caption,
    parse_mode: "HTML",
    reply_markup: kb,
  });
  return true;
}

async function finalizePaidTopup(bot: Bot, ctx: Context, topup: any): Promise<boolean> {
  const result = await confirmTopupAndCredit(Number(topup.id), Number(topup.user_id));

  try {
    await ctx.deleteMessage();
  } catch {}

  if (!result.credited) {
    await ctx.reply(
      `✅ Topup <code>${escapeHtml(topup.invoice)}</code> sudah pernah diproses sebelumnya.\n` +
        `💰 <b>Saldo Anda Saat Ini:</b> <code>${formatRupiah(result.newBalance)}</code>`,
      { parse_mode: "HTML" }
    );
    return false;
  }

  const kb = new InlineKeyboard()
    .text("🛍️ Beli Produk", "menu_katalog").primary()
    .text("💰 Topup Lagi", "menu_topup").primary()
    .row()
    .text("🏠 Menu Utama", "menu_start");

  await ctx.reply(
    "🎉 <b>TOPUP SALDO BERHASIL!</b>\n" +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `🆔 <b>Invoice:</b> <code>${escapeHtml(topup.invoice)}</code>\n` +
      `➕ <b>Saldo Masuk:</b> ${formatRupiah(result.addedAmount)}\n` +
      `💰 <b>Total Saldo Anda:</b> <code>${formatRupiah(result.newBalance)}</code>\n` +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      "Saldo siap digunakan untuk transaksi instan!",
    { parse_mode: "HTML", reply_markup: kb }
  );

  try {
    await bot.api.sendMessage(
      ADMIN_ID,
      "💵 <b>TOPUP SALDO MASUK (QRIS)!</b>\n\n" +
        `🆔 <b>Invoice:</b> <code>${escapeHtml(topup.invoice)}</code>\n` +
        `👤 <b>User:</b> ${escapeHtml(ctx.from?.first_name || "User")} (@${ctx.from?.username || "-"} | <code>${topup.user_id}</code>)\n` +
        `💰 <b>Saldo Masuk:</b> ${formatRupiah(result.addedAmount)}\n` +
        `🧾 <b>Total Dibayar:</b> ${formatRupiah(Number(topup.total_amount))}\n` +
        `💳 <b>Saldo User Baru:</b> ${formatRupiah(result.newBalance)}`,
      { parse_mode: "HTML" }
    );
  } catch {}

  return true;
}

export async function handleTopupCustomInput(ctx: Context, rawText: string): Promise<boolean> {
  if (!ctx.from) return false;
  const cleaned = rawText.replace(/[^\d]/g, "");
  const amount = Number(cleaned);

  if (!cleaned || !Number.isSafeInteger(amount) || amount < MIN_SIBAGI_AMOUNT || amount > MAX_SIBAGI_AMOUNT) {
    const cancelKb = new InlineKeyboard().text("❌ Batal", "cancel_state").danger();
    await ctx.reply(
      `⚠️ Format nominal tidak valid.\nMasukkan angka antara <b>${formatRupiah(MIN_SIBAGI_AMOUNT)}</b> sampai <b>${formatRupiah(MAX_SIBAGI_AMOUNT)}</b> (contoh: <code>15000</code>).`,
      { parse_mode: "HTML", reply_markup: cancelKb }
    );
    return true;
  }

  await clearUserState(ctx.from.id);
  const waitMsg = await ctx.reply("⚡ Menyiapkan QRIS topup, mohon tunggu...");
  await createAndSendTopupInvoice(ctx, amount);
  try {
    await ctx.api.deleteMessage(ctx.chat!.id, waitMsg.message_id);
  } catch {}
  return true;
}

export function registerTopupHandlers(bot: Bot): void {
  bot.command("topup", async (ctx) => {
    if (!ctx.from) return;
    await clearUserState(ctx.from.id);
    const arg = (ctx.match || "").trim().replace(/[^\d]/g, "");
    if (!arg) {
      await showTopupMenu(ctx, false);
      return;
    }
    const amount = Number(arg);
    const waitMsg = await ctx.reply("⚡ Menyiapkan QRIS topup...");
    await createAndSendTopupInvoice(ctx, amount);
    try {
      await ctx.api.deleteMessage(ctx.chat.id, waitMsg.message_id);
    } catch {}
  });

  bot.callbackQuery("menu_topup", async (ctx) => {
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    await clearUserState(ctx.from.id);
    await showTopupMenu(ctx, true);
  });

  bot.callbackQuery(/^topup_nom_(\d+)$/, async (ctx) => {
    const amount = Number(ctx.match[1]);
    if (!PRESET_AMOUNTS.includes(amount)) {
      await ctx.answerCallbackQuery({ text: "Nominal tidak valid.", show_alert: true });
      return;
    }
    try {
      await ctx.answerCallbackQuery({ text: "⚡ Memeriksa & membuat QRIS..." });
    } catch {}
    await clearUserState(ctx.from.id);
    const created = await createAndSendTopupInvoice(ctx, amount);
    if (created) {
      try {
        await ctx.deleteMessage();
      } catch {}
    }
  });

  bot.callbackQuery("topup_custom", async (ctx) => {
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    const allowed = await checkQrisCreationAllowed(ctx, ctx.from.id);
    if (!allowed) return;

    await setUserState(ctx.from.id, "AWAITING_TOPUP_AMOUNT");
    const kb = new InlineKeyboard().text("❌ Batal", "cancel_state").danger();
    const msg =
      "✏️ <b>INPUT NOMINAL TOPUP</b>\n" +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `Silakan ketik nominal topup yang diinginkan (minimal <b>${formatRupiah(MIN_SIBAGI_AMOUNT)}</b>, maksimal <b>${formatRupiah(MAX_SIBAGI_AMOUNT)}</b>).\n\n` +
      "Contoh: <code>15000</code> atau <code>25000</code>";
    try {
      await ctx.editMessageText(msg, { parse_mode: "HTML", reply_markup: kb });
    } catch {
      await ctx.reply(msg, { parse_mode: "HTML", reply_markup: kb });
    }
  });

  bot.callbackQuery(/^topup_cek_(\d+)$/, async (ctx) => {
    const topupId = Number(ctx.match[1]);
    try {
      await ctx.answerCallbackQuery({ text: "🔍 Memeriksa status pembayaran..." });
    } catch {}

    const { data: topup } = await supabase
      .from("topups")
      .select("*")
      .eq("id", topupId)
      .maybeSingle();

    if (!topup || Number(topup.user_id) !== ctx.from.id) {
      await ctx.reply("❌ Data topup tidak ditemukan.");
      return;
    }

    if (topup.status === "PAID") {
      try {
        await ctx.deleteMessage();
      } catch {}
      await ctx.reply(
        `✅ Topup <code>${escapeHtml(topup.invoice)}</code> sudah lunas dan saldonya telah masuk.`,
        { parse_mode: "HTML" }
      );
      return;
    }

    if (topup.status === "CANCELLED" || topup.status === "EXPIRED") {
      await ctx.reply(`⚠️ Tagihan topup <code>${escapeHtml(topup.invoice)}</code> sudah berstatus <b>${topup.status}</b>.`, {
        parse_mode: "HTML",
      });
      return;
    }

    let statusRes;
    try {
      statusRes = await getSibagiPaymentStatus(topup.payment_id);
    } catch (err: any) {
      console.error("getSibagiPaymentStatus error:", err);
      await ctx.reply("⚠️ Gagal menghubungi server pembayaran. Silakan tekan <b>🔄 Cek Status</b> lagi beberapa detik kemudian.", {
        parse_mode: "HTML",
      });
      return;
    }

    const evalRes = evaluateSibagiStatus(statusRes, String(topup.payment_id), Number(topup.total_amount));

    if (evalRes.isPaid) {
      await finalizePaidTopup(bot, ctx, topup);
      return;
    }

    const isPastExpired = topup.expired_at && new Date(topup.expired_at).getTime() < Date.now();
    if (evalRes.isExpiredOrFailed || isPastExpired) {
      await supabase.from("topups").update({ status: "EXPIRED" }).eq("id", topup.id).eq("status", "PENDING");
      try {
        await ctx.deleteMessage();
      } catch {}
      const kb = new InlineKeyboard().text("💰 Buat Topup Baru", "menu_topup").primary();
      await ctx.reply(
        `⌛ <b>Tagihan topup <code>${escapeHtml(topup.invoice)}</code> telah kadaluarsa.</b>\nSilakan buat tagihan topup baru.`,
        { parse_mode: "HTML", reply_markup: kb }
      );
      return;
    }

    await ctx.reply(
      "⏳ <b>PEMBAYARAN BELUM TERDETEKSI</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `🆔 Invoice: <code>${escapeHtml(topup.invoice)}</code>\n` +
        `💵 Total Bayar: <b>${formatRupiah(Number(topup.total_amount))}</b>\n\n` +
        "Jika Anda baru saja transfer, tunggu 5–10 detik lalu tekan <b>🔄 Cek Status</b> kembali.",
      { parse_mode: "HTML" }
    );
  });

  bot.callbackQuery(/^topup_batal_(\d+)$/, async (ctx) => {
    const topupId = Number(ctx.match[1]);
    try {
      await ctx.answerCallbackQuery({ text: "Memproses pembatalan..." });
    } catch {}

    const { data: topup } = await supabase
      .from("topups")
      .select("*")
      .eq("id", topupId)
      .maybeSingle();

    if (!topup || Number(topup.user_id) !== ctx.from.id) {
      await ctx.reply("❌ Data topup tidak ditemukan.");
      return;
    }

    if (topup.status !== "PENDING") {
      await ctx.reply(`⚠️ Topup ini sudah berstatus <b>${topup.status}</b>.`, { parse_mode: "HTML" });
      return;
    }

    // Pengaman ekstra: cek sekali ke Sibagi siapa tahu user sudah telanjur transfer!
    try {
      const statusRes = await getSibagiPaymentStatus(topup.payment_id, 6000);
      const evalRes = evaluateSibagiStatus(statusRes, String(topup.payment_id), Number(topup.total_amount));
      if (evalRes.isPaid) {
        await finalizePaidTopup(bot, ctx, topup);
        return;
      }
    } catch {
      // Abaikan error pengecekan cepat, lanjut batalkan
    }

    await supabase
      .from("topups")
      .update({ status: "CANCELLED" })
      .eq("id", topup.id)
      .eq("status", "PENDING");

    try {
      await ctx.deleteMessage();
    } catch {}

    const kb = new InlineKeyboard()
      .text("💰 Topup Lagi", "menu_topup").primary()
      .text("🏠 Menu Utama", "menu_start");

    await ctx.reply(
      `🛑 <b>Topup <code>${escapeHtml(topup.invoice)}</code> telah dibatalkan.</b>`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  });
}
