import { Bot, Context, InlineKeyboard } from "grammy";
import { ADMIN_ID, escapeHtml, formatRupiah, formatWib, isAdmin } from "./config.js";
import {
  claimVoucher,
  clearUserState,
  ensureUser,
  getUserActiveDiscountVouchers,
  setUserState,
  supabase,
  UserState,
  VoucherType,
} from "./supabase.js";

export function formatDiscountLabel(
  percent: number,
  maxDiscount?: number | null,
  minPurchase?: number | null
): string {
  const details: string[] = [];
  if (maxDiscount && maxDiscount > 0) details.push(`Maks. ${formatRupiah(maxDiscount)}`);
  if (minPurchase && minPurchase > 0) details.push(`Min. belanja ${formatRupiah(minPurchase)}`);
  return `Diskon ${percent}%${details.length > 0 ? ` (${details.join(" • ")})` : ""}`;
}

function formatVoucherBenefit(v: any): string {
  if (v?.voucher_type === "DISCOUNT_PERCENT") {
    const maxDisc = v.max_discount != null && Number(v.max_discount) > 0 ? Number(v.max_discount) : null;
    const minPurch = v.min_purchase != null && Number(v.min_purchase) > 0 ? Number(v.min_purchase) : null;
    return `🏷️ ${formatDiscountLabel(Number(v.reward_amount), maxDisc, minPurch)}`;
  }
  return `💰 Bonus Saldo ${formatRupiah(Number(v.reward_amount))}`;
}

export async function processVoucherClaim(ctx: Context, rawCode: string): Promise<void> {
  if (!ctx.from) return;
  const code = rawCode.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "");
  if (!code || code.length < 2) {
    const kb = new InlineKeyboard().text("❌ Batal", "cancel_state").danger();
    await ctx.reply("⚠️ Kode voucher tidak valid. Ketik kode promo (contoh: <code>DISKON20</code> atau <code>GAJIAN</code>).", {
      parse_mode: "HTML",
      reply_markup: kb,
    });
    return;
  }

  await ensureUser(ctx.from);

  let res;
  try {
    res = await claimVoucher(code, ctx.from.id);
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

  if (res.voucherType === "DISCOUNT_PERCENT") {
    const discLabel = formatDiscountLabel(res.reward, res.maxDiscount, res.minPurchase);
    await ctx.reply(
      "🎉 <b>VOUCHER DISKON BERHASIL DIKLAIM!</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `🎟️ <b>Kode:</b> <code>${escapeHtml(code)}</code>\n` +
        `🏷️ <b>Potongan:</b> <b>${escapeHtml(discLabel)}</b>\n` +
        (res.expiresAt ? `⏳ <b>Berlaku Hingga:</b> ${formatWib(res.expiresAt)}\n` : "") +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "✅ Voucher tersimpan di akun Anda dan akan <b>otomatis terpasang</b> saat checkout produk" +
        (res.minPurchase ? ` (minimal belanja ${formatRupiah(res.minPurchase)})` : "") +
        "!",
      { parse_mode: "HTML", reply_markup: kb }
    );

    try {
      await ctx.api.sendMessage(
        ADMIN_ID,
        `🎟️ <b>VOUCHER DISKON DIKLAIM!</b>\n\n` +
          `👤 <b>User:</b> ${escapeHtml(ctx.from.first_name || "User")} (@${ctx.from.username || "-"} | <code>${ctx.from.id}</code>)\n` +
          `🏷️ <b>Kode:</b> <code>${escapeHtml(code)}</code>\n` +
          `🔖 <b>Potongan:</b> ${escapeHtml(discLabel)}`,
        { parse_mode: "HTML" }
      );
    } catch {}
    return;
  }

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
        `• <code>${escapeHtml(v.code)}</code> — <b>${escapeHtml(formatVoucherBenefit(v))}</b>\n` +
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

const ADMIN_CREATE_VOUCHER_HELP =
  "➕ <b>BUAT KODE VOUCHER BARU</b>\n" +
  "━━━━━━━━━━━━━━━━━━━━━━\n" +
  "Kirim dengan format:\n" +
  "<code>KODE | NILAI | KUOTA | HARI_AKTIF | MAKS_POTONGAN | MIN_BELANJA</code>\n\n" +
  "1️⃣ <b>Voucher Diskon Persen</b> <i>(pakai tanda %)</i>:\n" +
  "• <code>DISKON10 | 10% | 50 | 3</code>\n" +
  "  <i>(Diskon 10%, kuota 50, aktif 3 hari, tanpa batas maks/min)</i>\n" +
  "• <code>DISKON20 | 20% | 50 | 3 | 10000</code>\n" +
  "  <i>(Diskon 20%, maks potongan Rp 10.000)</i>\n" +
  "• <code>HEMAT15 | 15% | 50 | 3 | 10000 | 25000</code>\n" +
  "  <i>(Diskon 15%, maks Rp 10.000, min. belanja Rp 25.000)</i>\n" +
  "• <code>PROMO10 | 10% | 50 | 3 | 0 | 20000</code>\n" +
  "  <i>(Diskon 10%, tanpa batas maks, min. belanja Rp 20.000)</i>\n\n" +
  "2️⃣ <b>Voucher Bonus Saldo</b> <i>(nominal rupiah)</i>:\n" +
  "• <code>GAJIAN | 2000 | 50 | 3</code>\n" +
  "  <i>(Bonus saldo Rp 2.000, kuota 50 user, aktif 3 hari)</i>\n\n" +
  "💡 <i>HARI_AKTIF, MAKS_POTONGAN, dan MIN_BELANJA bersifat opsional (isi 0 jika tidak dibatasi).</i>";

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
      await ctx.reply(`⚠️ Format kurang lengkap.\n\n${ADMIN_CREATE_VOUCHER_HELP}`, {
        parse_mode: "HTML",
        reply_markup: cancelKb,
      });
      return true;
    }

    const code = parts[0].toUpperCase().replace(/[^A-Z0-9_-]/g, "");
    const rawValue = parts[1];
    const isPercent = rawValue.includes("%");
    const voucherType: VoucherType = isPercent ? "DISCOUNT_PERCENT" : "BALANCE";
    const reward = Number(rawValue.replace(/[^\d]/g, ""));
    const maxUses = Number(parts[2].replace(/[^\d]/g, ""));
    const days = parts[3] ? Number(parts[3].replace(/[^\d]/g, "")) : 0;
    const rawMaxDiscount = parts[4] ? Number(parts[4].replace(/[^\d]/g, "")) : 0;
    const maxDiscount = isPercent && Number.isSafeInteger(rawMaxDiscount) && rawMaxDiscount > 0 ? rawMaxDiscount : null;
    const rawMinPurchase = parts[5] ? Number(parts[5].replace(/[^\d]/g, "")) : 0;
    const minPurchase = isPercent && Number.isSafeInteger(rawMinPurchase) && rawMinPurchase > 0 ? rawMinPurchase : 0;

    if (!code || code.length < 2 || code.length > 32) {
      await ctx.reply("⚠️ Kode voucher harus 2–32 karakter (huruf/angka tanpa spasi).", {
        reply_markup: cancelKb,
      });
      return true;
    }

    if (isPercent) {
      if (!Number.isSafeInteger(reward) || reward < 1 || reward > 100) {
        await ctx.reply("⚠️ Nilai diskon persen harus antara <b>1%</b> sampai <b>100%</b> (contoh: <code>10%</code> atau <code>20%</code>).", {
          parse_mode: "HTML",
          reply_markup: cancelKb,
        });
        return true;
      }
    } else if (!Number.isSafeInteger(reward) || reward <= 0) {
      await ctx.reply("⚠️ Nominal bonus saldo harus berupa angka > 0 (atau tambahkan tanda <code>%</code> untuk diskon persen).", {
        parse_mode: "HTML",
        reply_markup: cancelKb,
      });
      return true;
    }

    if (!Number.isSafeInteger(maxUses) || maxUses <= 0) {
      await ctx.reply("⚠️ Kuota harus berupa angka > 0.", {
        reply_markup: cancelKb,
      });
      return true;
    }

    const expiresAt =
      days > 0 ? new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString() : null;

    const payload: Record<string, any> = {
      code,
      voucher_type: voucherType,
      reward_amount: reward,
      max_discount: maxDiscount,
      min_purchase: minPurchase,
      max_uses: maxUses,
      used_count: 0,
      expires_at: expiresAt,
      is_active: true,
    };

    const { error } = await supabase.from("vouchers").upsert(payload, { onConflict: "code" });

    if (error) {
      const msg = error.message || "";
      if (msg.includes("min_purchase")) {
        await ctx.reply(
          "❌ <b>Database Supabase belum di-upgrade ke V4!</b>\n\n" +
            "Jalankan file <code>supabase_upgrade_v4_min_purchase.sql</code> 1x di Supabase Dashboard → SQL Editor → Run, lalu ulangi buat voucher.",
          { parse_mode: "HTML", reply_markup: cancelKb }
        );
        return true;
      }
      if (msg.includes("voucher_type") || msg.includes("max_discount")) {
        await ctx.reply(
          "❌ <b>Database Supabase belum di-upgrade ke V3!</b>\n\n" +
            "Jalankan file <code>supabase_upgrade_v3_discount_voucher.sql</code> 1x di Supabase Dashboard → SQL Editor → Run, lalu ulangi buat voucher.",
          { parse_mode: "HTML", reply_markup: cancelKb }
        );
        return true;
      }
      await ctx.reply(
        `❌ Gagal membuat voucher: <code>${escapeHtml(msg)}</code>`,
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

    const benefitLine = isPercent
      ? `🏷️ <b>Potongan Diskon:</b> ${escapeHtml(formatDiscountLabel(reward, maxDiscount, minPurchase || null))}\n`
      : `💰 <b>Bonus Saldo:</b> ${formatRupiah(reward)}\n`;

    await ctx.reply(
      "✅ <b>VOUCHER BERHASIL DIBUAT!</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `🎟️ <b>Kode:</b> <code>${escapeHtml(code)}</code>\n` +
        benefitLine +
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

async function buildVoucherPromptText(userId: number): Promise<string> {
  const activeDiscounts = await getUserActiveDiscountVouchers(userId);
  let activeSection = "";
  if (activeDiscounts.length > 0) {
    activeSection =
      "\n\n🎫 <b>Voucher Diskon Aktif di Akun Anda:</b>\n" +
      activeDiscounts
        .map(
          (v) =>
            `• <code>${escapeHtml(v.code)}</code> — ${escapeHtml(formatDiscountLabel(v.discountPercent, v.maxDiscount, v.minPurchase))}` +
            (v.expiresAt ? ` <i>(s/d ${formatWib(v.expiresAt)})</i>` : "")
        )
        .join("\n") +
      "\n<i>(Otomatis terpasang saat checkout produk!)</i>";
  }

  return (
    "🎟️ <b>KLAIM KODE VOUCHER / PROMO</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    "Ketik kode voucher yang Anda miliki (contoh: <code>DISKON20</code> atau <code>GAJIAN</code>):\n\n" +
    "• <b>Voucher Bonus Saldo</b> → saldo langsung masuk.\n" +
    "• <b>Voucher Diskon (%)</b> → tersimpan di akun & otomatis memotong harga saat checkout.\n\n" +
    "<i>Shortcut cepat:</i> <code>/voucher KODE</code>" +
    activeSection
  );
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
    const msg = await buildVoucherPromptText(ctx.from.id);
    await ctx.reply(msg, { parse_mode: "HTML", reply_markup: kb });
  });

  bot.callbackQuery("menu_voucher", async (ctx) => {
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    await setUserState(ctx.from.id, "AWAITING_VOUCHER_CODE");
    const kb = new InlineKeyboard().text("❌ Batal", "cancel_state").danger();
    const msg = await buildVoucherPromptText(ctx.from.id);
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
    await ctx.editMessageText(ADMIN_CREATE_VOUCHER_HELP, { parse_mode: "HTML", reply_markup: kb });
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

    const remainingQuota = Math.max(0, Number(v.max_uses) - Number(v.used_count));
    const isDiscount = v.voucher_type === "DISCOUNT_PERCENT";
    const maxDisc = v.max_discount != null && Number(v.max_discount) > 0 ? Number(v.max_discount) : null;
    const minPurch = v.min_purchase != null && Number(v.min_purchase) > 0 ? Number(v.min_purchase) : null;

    const promoText = isDiscount
      ? `🎉 PROMO DISKON SPESIAL TOKO TUMBAL!\n\n` +
        `🎟️ Kode Voucher: ${v.code}\n` +
        `🏷️ Potongan: ${formatDiscountLabel(Number(v.reward_amount), maxDisc, minPurch)}\n` +
        `👥 Kuota terbatas: ${remainingQuota} orang tercepat!\n` +
        (v.expires_at ? `⏳ Berlaku hingga: ${formatWib(v.expires_at)}\n` : "") +
        `\nCara pakai:\n` +
        `• Ketik /voucher ${v.code} untuk simpan ke akun (otomatis terpasang saat checkout), ATAU\n` +
        `• Langsung masukkan kode ${v.code} di layar checkout produk!`
      : `🎉 PROMO SPESIAL TOKO TUMBAL!\n\n` +
        `Klaim kode voucher: ${v.code}\n` +
        `🎁 Hadiah: Saldo GRATIS ${formatRupiah(Number(v.reward_amount))}\n` +
        `👥 Kuota terbatas: ${remainingQuota} orang tercepat!\n` +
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
