import { Bot, Context, InlineKeyboard } from "grammy";
import { ADMIN_ID, escapeHtml, formatRupiah, formatWib, isAdmin } from "./config.js";
import {
  claimVoucherAndCredit,
  clearUserState,
  ensureUser,
  setUserState,
  supabase,
  UserState,
} from "./supabase.js";

export async function processVoucherClaim(ctx: Context, rawCode: string): Promise<void> {
  if (!ctx.from) return;
  const code = rawCode.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "");
  if (!code || code.length < 2) {
    const kb = new InlineKeyboard().text("❌ Batal", "cancel_state").danger();
    await ctx.reply("⚠️ Kode voucher tidak valid. Ketik kode promo (contoh: <code>GAJIAN</code>).", {
      parse_mode: "HTML",
      reply_markup: kb,
    });
    return;
  }

  await ensureUser(ctx.from);

  let res;
  try {
    res = await claimVoucherAndCredit(code, ctx.from.id);
  } catch (err: any) {
    await clearUserState(ctx.from.id);
    await ctx.reply(
      `❌ <b>Gagal memproses voucher.</b>\n<code>${escapeHtml(err?.message || String(err))}</code>`,
      { parse_mode: "HTML" }
    );
    return;
  }

  await clearUserState(ctx.from.id);

  if (!res.ok) {
    const kb = new InlineKeyboard()
      .text("🎟️ Coba Kode Lain", "menu_voucher").primary()
      .text("🏠 Menu Utama", "menu_start");
    await ctx.reply(`❌ <b>Klaim Voucher Gagal</b>\n${escapeHtml(res.reason)}`, {
      parse_mode: "HTML",
      reply_markup: kb,
    });
    return;
  }

  const kb = new InlineKeyboard()
    .text("🛍️ Beli Produk Sekarang", "menu_katalog").primary()
    .text("🏠 Menu Utama", "menu_start");

  await ctx.reply(
    "🎉 <b>VOUCHER BERHASIL DIKLAIM!</b>\n" +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `🎟️ <b>Kode:</b> <code>${escapeHtml(code)}</code>\n` +
      `➕ <b>Bonus Saldo:</b> ${formatRupiah(res.reward)}\n` +
      `💰 <b>Total Saldo Anda:</b> <code>${formatRupiah(res.newBalance)}</code>\n` +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      "Bonus saldo langsung siap dipakai untuk belanja instan!",
    { parse_mode: "HTML", reply_markup: kb }
  );

  try {
    await ctx.api.sendMessage(
      ADMIN_ID,
      `🎟️ <b>VOUCHER DIKLAIM!</b>\n\n` +
        `👤 <b>User:</b> ${escapeHtml(ctx.from.first_name || "User")} (@${ctx.from.username || "-"} | <code>${ctx.from.id}</code>)\n` +
        `🏷️ <b>Kode:</b> <code>${escapeHtml(code)}</code>\n` +
        `💵 <b>Bonus:</b> ${formatRupiah(res.reward)}`,
      { parse_mode: "HTML" }
    );
  } catch {}
}

export async function showAdminVoucherPanel(ctx: Context, edit = false): Promise<void> {
  if (!isAdmin(ctx.from?.id)) return;

  const { data: vouchers } = await supabase
    .from("vouchers")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(15);

  const list = vouchers || [];
  let text =
    "🎟️ <b>KELOLA KODE VOUCHER / PROMO</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━\n";

  const kb = new InlineKeyboard()
    .text("➕ Buat Voucher Baru", "adm_vch_create").success()
    .row();

  if (list.length === 0) {
    text += "Belum ada kode voucher yang dibuat.\n";
  } else {
    const nowMs = Date.now();
    for (const v of list) {
      const expired = v.expires_at && new Date(v.expires_at).getTime() < nowMs;
      const full = Number(v.used_count) >= Number(v.max_uses);
      const statusBadge = !v.is_active ? "⛔ Nonaktif" : expired ? "⌛ Expired" : full ? "✅ Habis" : "🟢 Aktif";
      text +=
        `• <code>${escapeHtml(v.code)}</code> — <b>${formatRupiah(Number(v.reward_amount))}</b>\n` +
        `  Kuota: ${v.used_count}/${v.max_uses} • ${statusBadge}` +
        (v.expires_at ? ` • s/d ${formatWib(v.expires_at)}` : "") +
        "\n\n";

      if (v.is_active && !expired && !full) {
        kb.text(`📢 Broadcast ${v.code}`, `adm_vch_bc_${v.code}`).primary()
          .text(`🗑️ Hapus ${v.code}`, `adm_vch_del_${v.code}`).danger()
          .row();
      } else {
        kb.text(`🗑️ Hapus ${v.code}`, `adm_vch_del_${v.code}`).danger().row();
      }
    }
  }

  kb.text("⚙️ Kembali ke Panel Admin", "adm_panel");

  if (edit) {
    try {
      await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb });
      return;
    } catch {}
  }
  await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
}

export async function handleVoucherStateInput(
  ctx: Context,
  userState: UserState
): Promise<boolean> {
  if (!ctx.from) return false;
  const text = (ctx.message?.text || "").trim();

  if (userState.state === "AWAITING_VOUCHER_CODE") {
    await processVoucherClaim(ctx, text);
    return true;
  }

  if (userState.state === "ADM_CREATE_VOUCHER" && isAdmin(ctx.from.id)) {
    const cancelKb = new InlineKeyboard().text("❌ Batal", "adm_cancel_state").danger();
    const parts = text.split("|").map((p) => p.trim());
    if (parts.length < 3) {
      await ctx.reply(
        "⚠️ Format kurang lengkap.\nGunakan: <code>KODE | NOMINAL | KUOTA | HARI_AKTIF(opsional)</code>\n\n" +
          "Contoh:\n<code>GAJIAN | 2000 | 50 | 3</code>\n<i>(Bonus Rp 2.000 untuk 50 user pertama, berlaku 3 hari)</i>",
        { parse_mode: "HTML", reply_markup: cancelKb }
      );
      return true;
    }

    const code = parts[0].toUpperCase().replace(/[^A-Z0-9_-]/g, "");
    const reward = Number(parts[1].replace(/[^\d]/g, ""));
    const maxUses = Number(parts[2].replace(/[^\d]/g, ""));
    const days = parts[3] ? Number(parts[3].replace(/[^\d]/g, "")) : 0;

    if (!code || code.length < 2 || code.length > 32) {
      await ctx.reply("⚠️ Kode voucher harus 2–32 karakter (huruf/angka tanpa spasi).", {
        reply_markup: cancelKb,
      });
      return true;
    }
    if (!Number.isSafeInteger(reward) || reward <= 0 || !Number.isSafeInteger(maxUses) || maxUses <= 0) {
      await ctx.reply("⚠️ Nominal bonus dan kuota harus berupa angka > 0.", {
        reply_markup: cancelKb,
      });
      return true;
    }

    const expiresAt =
      days > 0 ? new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString() : null;

    const { error } = await supabase.from("vouchers").upsert(
      {
        code,
        reward_amount: reward,
        max_uses: maxUses,
        used_count: 0,
        expires_at: expiresAt,
        is_active: true,
      },
      { onConflict: "code" }
    );

    if (error) {
      await ctx.reply(
        `❌ Gagal membuat voucher: <code>${escapeHtml(error.message)}</code>`,
        { parse_mode: "HTML", reply_markup: cancelKb }
      );
      return true;
    }

    await clearUserState(ctx.from.id);
    const kb = new InlineKeyboard()
      .text(`📢 Broadcast Kode ${code}`, `adm_vch_bc_${code}`).primary()
      .row()
      .text("🎟️ Kelola Voucher", "adm_vouchers")
      .text("⚙️ Panel Admin", "adm_panel");

    await ctx.reply(
      "✅ <b>VOUCHER BERHASIL DIBUAT!</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `🎟️ <b>Kode:</b> <code>${escapeHtml(code)}</code>\n` +
        `💰 <b>Bonus Saldo:</b> ${formatRupiah(reward)}\n` +
        `👥 <b>Kuota:</b> ${maxUses} pengguna\n` +
        `⏳ <b>Berlaku Hingga:</b> ${expiresAt ? formatWib(expiresAt) : "Tanpa batas waktu"}\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Klik tombol di bawah untuk langsung menyebarkan promo ini ke semua pengguna!",
      { parse_mode: "HTML", reply_markup: kb }
    );
    return true;
  }

  return false;
}

export function registerVoucherHandlers(bot: Bot): void {
  bot.command("voucher", async (ctx) => {
    if (!ctx.from) return;
    await clearUserState(ctx.from.id);
    const arg = (ctx.match || "").trim();
    if (arg) {
      await processVoucherClaim(ctx, arg);
      return;
    }
    await setUserState(ctx.from.id, "AWAITING_VOUCHER_CODE");
    const kb = new InlineKeyboard().text("❌ Batal", "cancel_state").danger();
    await ctx.reply(
      "🎟️ <b>KLAIM KODE VOUCHER / PROMO</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Ketik kode voucher yang Anda miliki (contoh: <code>GAJIAN</code>):\n\n" +
        "<i>Shortcut cepat:</i> <code>/voucher KODE</code>",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery("menu_voucher", async (ctx) => {
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    await setUserState(ctx.from.id, "AWAITING_VOUCHER_CODE");
    const kb = new InlineKeyboard().text("❌ Batal", "cancel_state").danger();
    const msg =
      "🎟️ <b>KLAIM KODE VOUCHER / PROMO</b>\n" +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      "Silakan ketik kode voucher/promo Anda di bawah ini (contoh: <code>GAJIAN</code>).\n\n" +
      "<i>Bonus saldo otomatis langsung masuk ke akun Anda!</i>";
    try {
      await ctx.editMessageText(msg, { parse_mode: "HTML", reply_markup: kb });
    } catch {
      await ctx.reply(msg, { parse_mode: "HTML", reply_markup: kb });
    }
  });

  bot.callbackQuery("adm_vouchers", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    await clearUserState(ctx.from.id);
    await showAdminVoucherPanel(ctx, true);
  });

  bot.callbackQuery("adm_vch_create", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    await setUserState(ctx.from.id, "ADM_CREATE_VOUCHER");
    const kb = new InlineKeyboard().text("❌ Batal", "adm_cancel_state").danger();
    await ctx.editMessageText(
      "➕ <b>BUAT KODE VOUCHER BARU</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Kirim dengan format:\n" +
        "<code>KODE | NOMINAL_SALDO | KUOTA | HARI_AKTIF (opsional)</code>\n\n" +
        "<b>Contoh:</b>\n" +
        "<code>GAJIAN | 2000 | 50 | 3</code>\n" +
        "<i>(Kode GAJIAN, bonus Rp 2.000, untuk 50 user pertama, aktif 3 hari)</i>",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^adm_vch_del_([A-Z0-9_-]+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    const code = ctx.match[1];
    await supabase.from("vouchers").delete().eq("code", code);
    try {
      await ctx.answerCallbackQuery({ text: `Voucher ${code} dihapus.` });
    } catch {}
    await showAdminVoucherPanel(ctx, true);
  });

  bot.callbackQuery(/^adm_vch_bc_([A-Z0-9_-]+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    const code = ctx.match[1];
    const { data: v } = await supabase.from("vouchers").select("*").eq("code", code).maybeSingle();
    if (!v) return ctx.answerCallbackQuery({ text: "Voucher tidak ditemukan.", show_alert: true });

    try {
      await ctx.answerCallbackQuery();
    } catch {}

    const { count: totalUsers } = await supabase
      .from("users")
      .select("*", { count: "exact", head: true })
      .gt("user_id", 0);

    const promoText =
      `🎉 PROMO SPESIAL TOKO TUMBAL!\n\n` +
      `Klaim kode voucher: ${v.code}\n` +
      `🎁 Hadiah: Saldo GRATIS ${formatRupiah(Number(v.reward_amount))}\n` +
      `👥 Kuota terbatas: ${Math.max(0, Number(v.max_uses) - Number(v.used_count))} orang tercepat!\n` +
      (v.expires_at ? `⏳ Berlaku hingga: ${formatWib(v.expires_at)}\n` : "") +
      `\nCara klaim: ketik /voucher ${v.code} sekarang juga!`;

    await setUserState(ctx.from.id, "ADM_BROADCAST_CONFIRM", {
      message: promoText,
      last_user_id: 0,
      total_target: totalUsers || 0,
      total_sent: 0,
      total_failed: 0,
      total_processed: 0,
    });

    const kb = new InlineKeyboard()
      .text("🚀 Kirim Broadcast Voucher Ini", "adm_bc_send").success()
      .row()
      .text("❌ Batal", "adm_cancel_state").danger();

    await ctx.editMessageText(
      "📢 <b>PRATINJAU BROADCAST VOUCHER</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `${escapeHtml(promoText)}\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `👥 <b>Target Penerima:</b> ${(totalUsers || 0).toLocaleString("id-ID")} pengguna\n` +
        "Siap kirim ke semua user?",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });
}
