import { Bot, Context, InlineKeyboard, InputFile } from "grammy";
import {
  ADMIN_ID,
  escapeHtml,
  formatRupiah,
  formatWib,
  MAX_QRIS_AMOUNT,
  MIN_QRIS_AMOUNT,
  QRIS_EXPIRE_MINUTES,
} from "./config.js";
import { checkCashiStatus, createCashiPayment } from "./cashi.js";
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
    `Pilih nominal topup di bawah ini, atau tekan <b>✏️ Nominal Lain</b> untuk mengetik nominal bebas (${formatRupiah(MIN_QRIS_AMOUNT)} – ${formatRupiah(MAX_QRIS_AMOUNT)}).\n\n` +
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
  if (!Number.isSafeInteger(amount) || amount < MIN_QRIS_AMOUNT || amount > MAX_QRIS_AMOUNT) {
    await ctx.reply(
      `⚠️ Nominal topup harus antara <b>${formatRupiah(MIN_QRIS_AMOUNT)}</b> sampai <b>${formatRupiah(MAX_QRIS_AMOUNT)}</b>.`,
      { parse_mode: "HTML" }
    );
    return false;
  }

  const allowed = await checkQrisCreationAllowed(ctx, ctx.from.id);
  if (!allowed) return false;

  await ensureUser(ctx.from);
  const suffix = `${Date.now().toString().slice(-6)}${Math.floor(Math.random() * 90 + 10)}`;
  const orderId = `TT-TOPUP-${ctx.from.id}-${suffix}`;

  let payment;
  try {
    payment = await createCashiPayment({
      amount,
      orderId,
      passFeeToBuyer: true,
      feePercent: 0.7,
    });
  } catch (err: any) {
    console.error("createCashiPayment topup error:", err);
    await ctx.reply(
      "❌ <b>Gagal membuat tagihan QRIS.</b>\nSilakan coba beberapa saat lagi atau hubungi admin.",
      { parse_mode: "HTML" }
    );
    return false;
  }

  const { data: newTopup, error } = await supabase
    .from("topups")
    .insert({
      invoice: payment.orderId,
      user_id: ctx.from.id,
      amount: payment.baseAmount,
      total_amount: payment.totalAmount,
      payment_id: payment.orderId,
      source: "QRIS",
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

  const kb = new InlineKeyboard()
    .text("🔄 Cek Status", `topup_cek_${newTopup.id}`).primary()
    .text("🔴 Batalkan Topup", `topup_batal_${newTopup.id}`).danger()
    .row()
    .text("💬 Bantuan Admin", "menu_admin");

  const caption =
    "🧾 <b>INVOICE TOPUP SALDO</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `🆔 <b>Invoice:</b> <code>${escapeHtml(payment.orderId)}</code>\n` +
    `💰 <b>Saldo Masuk:</b> ${formatRupiah(payment.baseAmount)}\n` +
    `🏷️ <b>Biaya Layanan:</b> ${formatRupiah(payment.feeAndUnique)}\n` +
    `💵 <b>TOTAL BAYAR:</b> <code>${formatRupiah(payment.totalAmount)}</code>\n` +
    `⏳ <b>Berlaku ${QRIS_EXPIRE_MINUTES} Menit Hingga:</b> ${formatWib(payment.expiredAt)}\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    "📌 <b>Cara Pembayaran:</b>\n" +
    "1. Scan QRIS di atas via <b>DANA, GoPay, OVO, ShopeePay, BCA, atau m-Banking</b>.\n" +
    "2. Setelah transfer berhasil, tekan tombol <b>🔄 Cek Status</b> di bawah agar saldo langsung masuk.\n" +
    `3. QRIS otomatis kadaluarsa dalam <b>${QRIS_EXPIRE_MINUTES} menit</b> jika belum dibayar.`;

  await ctx.replyWithPhoto(new InputFile(payment.qrBuffer, `${payment.orderId}.png`), {
    caption,
    parse_mode: "HTML",
    reply_markup: kb,
  });
  return true;
}

export async function notifyTopupCredited(
  bot: Bot,
  topup: any,
  addedAmount: number,
  newBalance: number,
  userInfo?: { firstName?: string | null; username?: string | null }
): Promise<void> {
  const kb = new InlineKeyboard()
    .text("🛍️ Beli Produk", "menu_katalog").primary()
    .text("💰 Topup Lagi", "menu_topup").primary()
    .row()
    .text("🏠 Menu Utama", "menu_start");

  try {
    await bot.api.sendMessage(
      Number(topup.user_id),
      "🎉 <b>TOPUP SALDO BERHASIL!</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `🆔 <b>Invoice:</b> <code>${escapeHtml(topup.invoice)}</code>\n` +
        `➕ <b>Saldo Masuk:</b> ${formatRupiah(addedAmount)}\n` +
        `💰 <b>Total Saldo Anda:</b> <code>${formatRupiah(newBalance)}</code>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Saldo siap digunakan untuk transaksi instan!",
      { parse_mode: "HTML", reply_markup: kb }
    );
  } catch {}

  try {
    await bot.api.sendMessage(
      ADMIN_ID,
      "💵 <b>TOPUP SALDO MASUK (QRIS)!</b>\n\n" +
        `🆔 <b>Invoice:</b> <code>${escapeHtml(topup.invoice)}</code>\n` +
        `👤 <b>User:</b> ${escapeHtml(userInfo?.firstName || "User")} (@${userInfo?.username || "-"} | <code>${topup.user_id}</code>)\n` +
        `💰 <b>Saldo Masuk:</b> ${formatRupiah(addedAmount)}\n` +
        `🧾 <b>Total Dibayar:</b> ${formatRupiah(Number(topup.total_amount))}\n` +
        `💳 <b>Saldo User Baru:</b> ${formatRupiah(newBalance)}`,
      { parse_mode: "HTML" }
    );
  } catch {}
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

  await notifyTopupCredited(bot, topup, result.addedAmount, result.newBalance, {
    firstName: ctx.from?.first_name,
    username: ctx.from?.username,
  });

  return true;
}

export async function handleTopupCustomInput(ctx: Context, rawText: string): Promise<boolean> {
  if (!ctx.from) return false;
  const cleaned = rawText.replace(/[^\d]/g, "");
  const amount = Number(cleaned);

  if (!cleaned || !Number.isSafeInteger(amount) || amount < MIN_QRIS_AMOUNT || amount > MAX_QRIS_AMOUNT) {
    const cancelKb = new InlineKeyboard().text("❌ Batal", "cancel_state").danger();
    await ctx.reply(
      `⚠️ Format nominal tidak valid.\nMasukkan angka antara <b>${formatRupiah(MIN_QRIS_AMOUNT)}</b> sampai <b>${formatRupiah(MAX_QRIS_AMOUNT)}</b> (contoh: <code>15000</code>).`,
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
    void ctx.answerCallbackQuery({ text: "⏳ Memuat menu topup..." }).catch(() => {});
    await Promise.all([clearUserState(ctx.from.id), showTopupMenu(ctx, true)]);
  });

  bot.callbackQuery(/^topup_nom_(\d+)$/, async (ctx) => {
    const amount = Number(ctx.match[1]);
    if (!PRESET_AMOUNTS.includes(amount)) {
      await ctx.answerCallbackQuery({ text: "Nominal tidak valid.", show_alert: true });
      return;
    }
    void ctx.answerCallbackQuery({ text: "⚡ Menyiapkan QRIS..." }).catch(() => {});
    void ctx.replyWithChatAction("upload_photo").catch(() => {});

    const [waitMsg] = await Promise.all([
      ctx.reply("⏳ <b>Sedang menyiapkan QRIS topup...</b>\n<i>Mohon tunggu sebentar...</i>", {
        parse_mode: "HTML",
      }),
      clearUserState(ctx.from.id),
    ]);

    const created = await createAndSendTopupInvoice(ctx, amount);
    try {
      await ctx.api.deleteMessage(ctx.chat!.id, waitMsg.message_id);
    } catch {}
    if (created) {
      try {
        await ctx.deleteMessage();
      } catch {}
    }
  });

  bot.callbackQuery("topup_custom", async (ctx) => {
    void ctx.answerCallbackQuery({ text: "⏳ Memeriksa..." }).catch(() => {});
    const allowed = await checkQrisCreationAllowed(ctx, ctx.from.id);
    if (!allowed) return;

    await setUserState(ctx.from.id, "AWAITING_TOPUP_AMOUNT");
    const kb = new InlineKeyboard().text("❌ Batal", "cancel_state").danger();
    const msg =
      "✏️ <b>INPUT NOMINAL TOPUP</b>\n" +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `Silakan ketik nominal topup yang diinginkan (minimal <b>${formatRupiah(MIN_QRIS_AMOUNT)}</b>, maksimal <b>${formatRupiah(MAX_QRIS_AMOUNT)}</b>).\n\n` +
      "Contoh: <code>15000</code> atau <code>25000</code>";
    try {
      await ctx.editMessageText(msg, { parse_mode: "HTML", reply_markup: kb });
    } catch {
      await ctx.reply(msg, { parse_mode: "HTML", reply_markup: kb });
    }
  });

  bot.callbackQuery(/^topup_cek_(\d+)$/, async (ctx) => {
    const topupId = Number(ctx.match[1]);
    void ctx.answerCallbackQuery({ text: "🔍 Mengecek status pembayaran..." }).catch(() => {});
    void ctx.replyWithChatAction("typing").catch(() => {});

    const [loadingMsg, topupRes] = await Promise.all([
      ctx.reply("🔍 <b>Sedang memeriksa status pembayaran...</b>", { parse_mode: "HTML" }),
      supabase.from("topups").select("*").eq("id", topupId).maybeSingle(),
    ]);

    const removeLoading = async () => {
      try {
        await ctx.api.deleteMessage(ctx.chat!.id, loadingMsg.message_id);
      } catch {}
    };

    const topup = topupRes.data;
    if (!topup || Number(topup.user_id) !== ctx.from.id) {
      await removeLoading();
      await ctx.reply("❌ Data topup tidak ditemukan.");
      return;
    }

    if (topup.status === "PAID") {
      await removeLoading();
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
      await removeLoading();
      await ctx.reply(
        `⚠️ Tagihan topup <code>${escapeHtml(topup.invoice)}</code> sudah berstatus <b>${topup.status}</b>.`,
        { parse_mode: "HTML" }
      );
      return;
    }

    const orderKey = String(topup.invoice || topup.payment_id);
    let statusRes;
    try {
      statusRes = await checkCashiStatus(orderKey);
    } catch (err: any) {
      console.error("checkCashiStatus topup error:", err);
      await removeLoading();
      await ctx.reply(
        "⚠️ Gagal menghubungi server pembayaran. Silakan tekan <b>🔄 Cek Status</b> lagi beberapa detik kemudian.",
        { parse_mode: "HTML" }
      );
      return;
    }

    await removeLoading();

    if (statusRes.isPaid) {
      await finalizePaidTopup(bot, ctx, topup);
      return;
    }

    const isPastExpired = topup.expired_at && new Date(topup.expired_at).getTime() < Date.now();
    if (statusRes.isExpiredOrFailed || isPastExpired) {
      await supabase
        .from("topups")
        .update({ status: "EXPIRED" })
        .eq("id", topup.id)
        .eq("status", "PENDING");
      try {
        await ctx.deleteMessage();
      } catch {}
      const kb = new InlineKeyboard().text("💰 Buat Topup Baru", "menu_topup").primary();
      await ctx.reply(
        `⌛ <b>Tagihan topup <code>${escapeHtml(topup.invoice)}</code> telah kadaluarsa (melewati batas ${QRIS_EXPIRE_MINUTES} menit).</b>\nSilakan buat tagihan topup baru.`,
        { parse_mode: "HTML", reply_markup: kb }
      );
      return;
    }

    await ctx.reply(
      "⏳ <b>PEMBAYARAN BELUM TERDETEKSI</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `🆔 Invoice: <code>${escapeHtml(topup.invoice)}</code>\n` +
        `💵 Total Bayar: <b>${formatRupiah(Number(topup.total_amount))}</b>\n` +
        `⏳ Berlaku Hingga: ${formatWib(topup.expired_at)}\n\n` +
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

    // Pengaman ekstra: cek sekali sebelum membatalkan siapa tahu user sudah telanjur bayar!
    try {
      const statusRes = await checkCashiStatus(String(topup.invoice || topup.payment_id), {
        timeoutMs: 6000,
      });
      if (statusRes.isPaid) {
        await finalizePaidTopup(bot, ctx, topup);
        return;
      }
    } catch {}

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
