import { Bot, Context, InlineKeyboard } from "grammy";
import { BOT_TOKEN, escapeHtml, formatRupiah, isAdmin } from "./config.js";
import { formatCookieStockLines, summarizeUserIds } from "./cookieFormat.js";
import {
  adminAddUserBalance,
  clearUserState,
  DeliveryType,
  getActiveProducts,
  getProductById,
  getRestockNotifyEnabled,
  Product,
  setRestockNotifyEnabled,
  setUserState,
  supabase,
  syncProductStock,
  UserState,
} from "./supabase.js";

const BROADCAST_CHUNK_LIMIT = 800;
const BROADCAST_CONCURRENCY = 25;
const BROADCAST_BATCH_INTERVAL_MS = 1050;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function getProductIconAndUnit(productName: string): { icon: string; unit: string } {
  const lower = productName.toLowerCase();
  if (lower.includes("cookie")) return { icon: "🍪", unit: "cookie" };
  if (lower.includes("fp") || lower.includes("fingerprint")) return { icon: "🧬", unit: "FP" };
  return { icon: "📦", unit: "item" };
}

function buildRestockMessage(product: Product, addedQty: number, totalStock: number): {
  html: string;
  keyboard: InlineKeyboard;
} {
  const { icon, unit } = getProductIconAndUnit(product.name);
  const html =
    `${icon} <b>STOK ${escapeHtml(product.name.toUpperCase())} BARU</b>\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `📦 <b>Masuk:</b> +${addedQty} ${unit}\n` +
    `🗄️ <b>Total stok:</b> ${totalStock}\n` +
    `💰 <b>Harga:</b> ${formatRupiah(product.price)}/${unit}\n\n` +
    "🛒 <b>Cara beli:</b>\n" +
    `/katalog → ${icon} ${escapeHtml(product.name)}\n\n` +
    "<i>Stok terbatas — siapa cepat dia dapat.</i>";

  const keyboard = new InlineKeyboard()
    .text(`🛒 Beli ${product.name}`, `detail_${product.id}`).primary();

  return { html, keyboard };
}

async function sendBroadcastMessageSafe(
  bot: Bot,
  uid: number,
  htmlText: string,
  replyMarkup?: InlineKeyboard
): Promise<boolean> {
  const opts: any = { parse_mode: "HTML" };
  if (replyMarkup) opts.reply_markup = replyMarkup;

  try {
    await bot.api.sendMessage(uid, htmlText, opts);
    return true;
  } catch (err: any) {
    const retryAfter = Number(err?.parameters?.retry_after || 0);
    if (retryAfter > 0 && retryAfter <= 10) {
      await sleep((retryAfter + 0.5) * 1000);
      try {
        await bot.api.sendMessage(uid, htmlText, opts);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

async function dispatchRestockBroadcast(
  bot: Bot,
  ctx: Context,
  product: Product,
  addedQty: number,
  totalStock: number
): Promise<void> {
  if (!ctx.from || addedQty <= 0) return;
  const { html, keyboard } = buildRestockMessage(product, addedQty, totalStock);

  const { data: users } = await supabase
    .from("users")
    .select("user_id")
    .gt("user_id", 0)
    .order("user_id", { ascending: true })
    .limit(BROADCAST_CHUNK_LIMIT);

  const ids = (users || []).map((u: any) => Number(u.user_id)).filter((id) => id > 0);
  if (ids.length === 0) return;

  let sent = 0;
  let failed = 0;

  for (let i = 0; i < ids.length; i += BROADCAST_CONCURRENCY) {
    const batchStart = Date.now();
    const batch = ids.slice(i, i + BROADCAST_CONCURRENCY);
    const results = await Promise.all(
      batch.map((uid) => sendBroadcastMessageSafe(bot, uid, html, keyboard))
    );
    for (const ok of results) {
      if (ok) sent++;
      else failed++;
    }
    if (i + BROADCAST_CONCURRENCY < ids.length) {
      const waitMs = BROADCAST_BATCH_INTERVAL_MS - (Date.now() - batchStart);
      if (waitMs > 0) await sleep(waitMs);
    }
  }

  const lastUserId = ids[ids.length - 1];
  const { count: remainingCount } = await supabase
    .from("users")
    .select("*", { count: "exact", head: true })
    .gt("user_id", lastUserId);
  const remaining = remainingCount || 0;

  if (remaining > 0) {
    await setUserState(ctx.from.id, "ADM_BROADCAST_NEXT", {
      raw_html: html,
      restock_product_id: product.id,
      restock_product_name: product.name,
      last_user_id: lastUserId,
      total_target: ids.length + remaining,
      total_sent: sent,
      total_failed: failed,
      total_processed: ids.length,
    });
    const nextChunk = Math.min(BROADCAST_CHUNK_LIMIT, remaining);
    const kb = new InlineKeyboard()
      .text(`▶️ Lanjut Kirim Notif (${nextChunk} User)`, "adm_bc_next").success()
      .row()
      .text("🛑 Hentikan", "adm_cancel_state").danger();

    await ctx.reply(
      `📣 <b>Notif Stok Masuk Tahap 1 Terkirim!</b>\n` +
        `✅ Berhasil: <b>${sent}</b> • ❌ Gagal: <b>${failed}</b> • ⏳ Sisa: <b>${remaining} user</b>`,
      { parse_mode: "HTML", reply_markup: kb }
    );
    return;
  }

  await ctx.reply(
    `📣 <b>Notifikasi Stok Masuk Terkirim ke Pengguna!</b>\n` +
      `✅ Berhasil: <b>${sent}</b> • ❌ Gagal / Blokir: <b>${failed}</b>`,
    { parse_mode: "HTML" }
  );
}

function buildAdminPanelKeyboard(restockNotifyOn: boolean): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text("➕ Tambah Produk", "adm_add_prod").success()
    .text("✏️ Edit Produk", "adm_edit_prod_list").primary()
    .row()
    .text("📦 Tambah Stok", "adm_add_stock_list").primary()
    .text("📉 Kurangi / Hapus Stok", "adm_del_stock_list").danger()
    .row()
    .text("🗑️ Hapus Produk", "adm_del_prod_list").danger()
    .text("💳 Tambah Saldo User", "adm_add_saldo").success()
    .row()
    .text("📢 Broadcast", "adm_broadcast").primary();

  if (restockNotifyOn) {
    kb.text("🔔 Notif Stok: ON", "adm_toggle_restock_notif").success();
  } else {
    kb.text("🔕 Notif Stok: OFF", "adm_toggle_restock_notif");
  }

  kb.row()
    .text("📋 Daftar Produk", "adm_list_prod")
    .text("🔄 Segarkan", "adm_panel")
    .row()
    .text("🏠 Menu Utama", "menu_start");

  return kb;
}

function getTodayStartWibIso(): string {
  const now = new Date();
  const wibDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  return `${wibDate}T00:00:00+07:00`;
}

export async function showAdminPanel(ctx: Context, edit = false): Promise<void> {
  if (!isAdmin(ctx.from?.id)) {
    await ctx.reply("⛔ Akses ditolak. Menu ini khusus Admin.");
    return;
  }

  const todayIso = getTodayStartWibIso();

  const [usersRes, todayTrxRes, products, restockNotifyOn] = await Promise.all([
    supabase.from("users").select("balance"),
    supabase
      .from("transactions")
      .select("amount")
      .eq("status", "SELESAI")
      .gte("created_at", todayIso),
    getActiveProducts(),
    getRestockNotifyEnabled(),
  ]);

  const userRows = usersRes.data || [];
  const totalUsers = userRows.length;
  const totalBalance = userRows.reduce((acc: number, u: any) => acc + Number(u.balance || 0), 0);

  const todayRows = todayTrxRes.data || [];
  const todayCount = todayRows.length;
  const todayOmzet = todayRows.reduce((acc: number, t: any) => acc + Number(t.amount || 0), 0);

  const lowStockProducts = products.filter((p) => p.stock <= 3);
  const lowStockText =
    lowStockProducts.length > 0
      ? lowStockProducts
          .map((p) => `• ${escapeHtml(p.name)}: <b>${p.stock === 0 ? "HABIS" : `${p.stock} item`}</b>`)
          .join("\n")
      : "✅ Semua produk stok aman (> 3 item).";

  const text =
    "⚙️ <b>PANEL ADMIN — TOKO TUMBAL</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `👥 <b>Total User:</b> ${totalUsers} pengguna\n` +
    `💳 <b>Total Saldo Beredar:</b> ${formatRupiah(totalBalance)}\n` +
    `📈 <b>Transaksi Hari Ini:</b> ${todayCount} sukses (${formatRupiah(todayOmzet)})\n` +
    `📦 <b>Produk Aktif:</b> ${products.length} produk\n` +
    `🔔 <b>Notif Stok Masuk:</b> ${restockNotifyOn ? "<b>ON ✅</b>" : "<b>OFF 🔕</b>"}\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `⚠️ <b>Perlu Restock (≤ 3):</b>\n${lowStockText}\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    "<i>Command cepat:</i> <code>/tambahproduk</code>, <code>/tambahstok</code>, <code>/kurangstok</code>, <code>/hapusstok</code>, <code>/setstok</code>, <code>/hapusproduk</code>, <code>/addsaldo</code>";

  const panelKb = buildAdminPanelKeyboard(restockNotifyOn);

  if (edit) {
    try {
      await ctx.editMessageText(text, {
        parse_mode: "HTML",
        reply_markup: panelKb,
      });
      return;
    } catch {}
  }

  await ctx.reply(text, {
    parse_mode: "HTML",
    reply_markup: panelKb,
  });
}

async function addProductRecord(
  name: string,
  price: number,
  description: string | null,
  deliveryType: DeliveryType
) {
  const { data, error } = await supabase
    .from("products")
    .insert({
      name: name.trim(),
      price,
      stock: 0,
      description: description ? description.trim() : null,
      is_active: true,
      delivery_type: deliveryType,
    })
    .select("*")
    .single();

  if (error || !data) throw new Error(error?.message || "Gagal menambahkan produk");
  return data;
}

async function insertStockLines(
  productId: number,
  rawLines: string[]
): Promise<{ added: number; totalStock: number; extractedUserIds: string[] }> {
  const { formattedLines, extractedUserIds } = formatCookieStockLines(rawLines);

  if (formattedLines.length === 0) {
    throw new Error("Tidak ada baris stok yang valid.");
  }

  const rows = formattedLines.map((account_data) => ({
    product_id: productId,
    account_data,
    is_used: false,
  }));

  // Insert per batch 500 baris agar aman untuk file .txt besar
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    const { error } = await supabase.from("product_stocks").insert(chunk);
    if (error) throw new Error(`Gagal insert stok: ${error.message}`);
  }

  const totalStock = await syncProductStock(productId);
  return { added: formattedLines.length, totalStock, extractedUserIds };
}

export async function downloadTelegramTextFile(fileId: string, bot: Bot): Promise<string> {
  const file = await bot.api.getFile(fileId);
  if (!file.file_path) throw new Error("File path Telegram tidak tersedia");
  const url = `https://api.telegram.org/file/bot${BOT_TOKEN}/${file.file_path}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Gagal mengunduh file (HTTP ${res.status})`);
  return await res.text();
}

async function reduceProductStock(
  productId: number,
  qty: number
): Promise<{ removed: number; remaining: number }> {
  const product = await getProductById(productId);
  if (!product || !product.is_active) throw new Error("Produk tidak ditemukan.");

  if (product.delivery_type === "MANUAL") {
    const removed = Math.min(product.stock, qty);
    const remaining = Math.max(0, product.stock - qty);
    await supabase.from("products").update({ stock: remaining }).eq("id", product.id);
    return { removed, remaining };
  }

  const { data: items, error: selErr } = await supabase
    .from("product_stocks")
    .select("id")
    .eq("product_id", product.id)
    .eq("is_used", false)
    .order("id", { ascending: false })
    .limit(qty);

  if (selErr) throw new Error(`Gagal mengambil stok: ${selErr.message}`);
  if (!items || items.length === 0) {
    const remaining = await syncProductStock(product.id);
    return { removed: 0, remaining };
  }

  const ids = items.map((i: any) => i.id);
  const { error: delErr } = await supabase.from("product_stocks").delete().in("id", ids);
  if (delErr) throw new Error(`Gagal menghapus stok: ${delErr.message}`);

  const remaining = await syncProductStock(product.id);
  return { removed: ids.length, remaining };
}

async function deleteStockByKeyword(
  productId: number,
  keyword: string
): Promise<{ removed: number; remaining: number }> {
  const { data: matched, error: selErr } = await supabase
    .from("product_stocks")
    .select("id")
    .eq("product_id", productId)
    .eq("is_used", false)
    .ilike("account_data", `%${keyword}%`);

  if (selErr) throw new Error(`Gagal mencari stok: ${selErr.message}`);
  if (!matched || matched.length === 0) {
    const remaining = await syncProductStock(productId);
    return { removed: 0, remaining };
  }

  const ids = matched.map((i: any) => i.id);
  const { error: delErr } = await supabase.from("product_stocks").delete().in("id", ids);
  if (delErr) throw new Error(`Gagal menghapus stok: ${delErr.message}`);

  const remaining = await syncProductStock(productId);
  return { removed: ids.length, remaining };
}

async function clearAllProductStock(productId: number): Promise<{ removed: number }> {
  const product = await getProductById(productId);
  if (!product || !product.is_active) throw new Error("Produk tidak ditemukan.");

  if (product.delivery_type === "MANUAL") {
    const prev = product.stock;
    await supabase.from("products").update({ stock: 0 }).eq("id", product.id);
    return { removed: prev };
  }

  const { data: deleted, error } = await supabase
    .from("product_stocks")
    .delete()
    .eq("product_id", product.id)
    .eq("is_used", false)
    .select("id");

  if (error) throw new Error(`Gagal mengosongkan stok: ${error.message}`);
  await supabase.from("products").update({ stock: 0 }).eq("id", product.id);
  return { removed: deleted?.length || 0 };
}

async function showReduceStockOptions(ctx: Context, productId: number, edit = true): Promise<void> {
  const product = await getProductById(productId);
  if (!product || !product.is_active) {
    await ctx.reply("⚠️ Produk tidak ditemukan.");
    return;
  }

  const kb = new InlineKeyboard();
  if (product.stock > 0) {
    kb.text("➖ Kurangi Jumlah Stok", `adm_reduce_qty_${product.id}`).primary().row();
    if (product.delivery_type === "AUTO_TXT") {
      kb.text("🔍 Hapus Stok via Kata Kunci", `adm_del_stock_kw_${product.id}`).primary().row();
    }
    kb.text("🧹 Kosongkan Semua Stok (Jadi 0)", `adm_clear_stock_confirm_${product.id}`).danger().row();
  }
  kb.text("🔙 Pilih Produk Lain", "adm_del_stock_list")
    .text("⚙️ Panel Admin", "adm_panel");

  const text =
    `📉 <b>KELOLA / HAPUS STOK: ${escapeHtml(product.name)}</b>\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `🆔 <b>ID Produk:</b> #${product.id}\n` +
    `📊 <b>Stok Tersedia Saat Ini:</b> <b>${product.stock} item</b>\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    (product.stock > 0
      ? "Pilih tindakan pengurangan/penghapusan stok (nama produk tetap aman di katalog):"
      : "ℹ️ Stok produk ini sudah <b>0 (HABIS)</b>.");

  if (edit) {
    try {
      await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb });
      return;
    } catch {}
  }
  await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
}

async function showClearStockConfirm(ctx: Context, productId: number, edit = true): Promise<void> {
  const product = await getProductById(productId);
  if (!product || !product.is_active) {
    await ctx.reply("⚠️ Produk tidak ditemukan.");
    return;
  }

  const kb = new InlineKeyboard()
    .text("🧹 Ya, Kosongkan Semua Stok", `adm_clear_stock_exec_${product.id}`).danger()
    .row()
    .text("🔙 Batal", `adm_del_stock_prod_${product.id}`);

  const text =
    "⚠️ <b>KONFIRMASI KOSONGKAN STOK</b>\n" +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `📦 <b>Produk:</b> ${escapeHtml(product.name)} (#${product.id})\n` +
    `📊 <b>Stok yang Akan Dihapus:</b> <b>${product.stock} item</b>\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    "Semua stok yang belum terjual akan dihapus dan stok menjadi <b>0 [HABIS]</b>.\n" +
    "Nama produk tetap ada di katalog. Yakin lanjutkan?";

  if (edit) {
    try {
      await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb });
      return;
    } catch {}
  }
  await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
}

async function executeAddUserBalance(
  bot: Bot,
  ctx: Context,
  targetUserId: number,
  amount: number,
  note: string
): Promise<boolean> {
  if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
    await ctx.reply("⚠️ ID Telegram tidak valid.");
    return false;
  }
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    await ctx.reply("⚠️ Nominal saldo harus angka lebih dari 0.");
    return false;
  }

  const invoice = `ADMIN-${targetUserId}-${Date.now()}`;
  const finalNote = note.trim() || "Penambahan saldo manual oleh Admin";

  let newBalance: number;
  try {
    newBalance = await adminAddUserBalance(targetUserId, amount, "ADMIN_MANUAL", finalNote, invoice);
  } catch (err: any) {
    console.error("executeAddUserBalance error:", err);
    await ctx.reply(
      `❌ <b>Gagal menambahkan saldo!</b>\nPenyebab: <code>${escapeHtml(err?.message || String(err))}</code>`,
      { parse_mode: "HTML" }
    );
    return false;
  }

  let notifiedUser = true;
  try {
    await bot.api.sendMessage(
      targetUserId,
      "🎉 <b>SALDO DITAMBAHKAN OLEH ADMIN!</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `➕ <b>Nominal:</b> ${formatRupiah(amount)}\n` +
        `📝 <b>Catatan:</b> ${escapeHtml(finalNote)}\n` +
        `💰 <b>Saldo Anda Sekarang:</b> <code>${formatRupiah(newBalance)}</code>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━",
      { parse_mode: "HTML" }
    );
  } catch {
    notifiedUser = false;
  }

  const kb = new InlineKeyboard()
    .text("💳 Tambah Saldo Lagi", "adm_add_saldo").success()
    .row()
    .text("⚙️ Kembali ke Panel Admin", "adm_panel").primary();

  await ctx.reply(
    "✅ <b>SALDO BERHASIL DITAMBAHKAN!</b>\n" +
      "━━━━━━━━━━━━━━━━━━━━━━\n" +
      `🆔 <b>ID User:</b> <code>${targetUserId}</code>\n` +
      `➕ <b>Nominal Ditambah:</b> ${formatRupiah(amount)}\n` +
      `💰 <b>Saldo Baru User:</b> <code>${formatRupiah(newBalance)}</code>\n` +
      `📝 <b>Catatan:</b> ${escapeHtml(finalNote)}\n` +
      `📨 <b>Notif ke User:</b> ${notifiedUser ? "Terkirim ✅" : "Gagal (user belum chat bot) ⚠️"}`,
    { parse_mode: "HTML", reply_markup: kb }
  );
  return true;
}

async function showEditProductDetail(ctx: Context, productId: number, edit = true): Promise<void> {
  const product = await getProductById(productId);
  if (!product || !product.is_active) {
    await ctx.reply("⚠️ Produk tidak ditemukan atau sudah dihapus.");
    return;
  }

  const tipeLabel = product.delivery_type === "MANUAL" ? "🤝 Manual Admin" : "📄 Otomatis File .txt";
  const text =
    `✏️ <b>EDIT PRODUK #${product.id}</b>\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `🏷️ <b>Nama:</b> ${escapeHtml(product.name)}\n` +
    `💵 <b>Harga:</b> ${formatRupiah(product.price)}\n` +
    `📊 <b>Stok:</b> ${product.stock} item\n` +
    `🚚 <b>Tipe:</b> ${tipeLabel}\n` +
    `📝 <b>Deskripsi:</b>\n${escapeHtml(product.description || "(Belum ada deskripsi khusus)")}\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    "Pilih bagian yang ingin diubah:";

  const kb = new InlineKeyboard()
    .text("📝 Edit Deskripsi", `adm_edit_desc_${product.id}`).primary()
    .text("💵 Edit Harga", `adm_edit_price_${product.id}`).primary()
    .row()
    .text("🏷️ Edit Nama", `adm_edit_name_${product.id}`).primary()
    .text("🚚 Ganti Tipe", `adm_toggle_type_${product.id}`)
    .row()
    .text("📦 Tambah Stok Ini", `adm_stock_prod_${product.id}`).success()
    .row()
    .text("🔙 Daftar Produk", "adm_edit_prod_list")
    .text("⚙️ Panel Admin", "adm_panel");

  if (edit) {
    try {
      await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb });
      return;
    } catch {}
  }
  await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
}

async function showDeleteConfirm(ctx: Context, productId: number, edit = true): Promise<void> {
  const product = await getProductById(productId);
  if (!product || !product.is_active) {
    await ctx.reply("⚠️ Produk tidak ditemukan atau sudah dihapus.");
    return;
  }

  const warning =
    product.stock > 0
      ? `\n⚠️ <b>PERHATIAN:</b> Produk ini masih memiliki <b>${product.stock} stok tersedia</b>. Jika dihapus, produk dan sisa stoknya akan dihapus dari katalog!\n`
      : "\nℹ️ Stok produk ini saat ini <b>0 (HABIS)</b>.\n";

  const text =
    `🗑️ <b>KONFIRMASI HAPUS PRODUK</b>\n` +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    `🆔 <b>ID:</b> #${product.id}\n` +
    `📦 <b>Nama:</b> ${escapeHtml(product.name)}\n` +
    `💵 <b>Harga:</b> ${formatRupiah(product.price)}\n` +
    `📊 <b>Stok:</b> ${product.stock} item` +
    warning +
    "━━━━━━━━━━━━━━━━━━━━━━\n" +
    "Riwayat transaksi lama tetap aman. Yakin ingin menghapus produk ini?";

  const kb = new InlineKeyboard()
    .text("🗑️ Ya, Hapus Produk", `adm_del_exec_${product.id}`).danger()
    .row()
    .text("🔙 Batal", "adm_del_prod_list");

  if (edit) {
    try {
      await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb });
      return;
    } catch {}
  }
  await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
}

export async function handleAdminStateInput(
  bot: Bot,
  ctx: Context,
  userState: UserState
): Promise<boolean> {
  if (!ctx.from || !isAdmin(ctx.from.id)) return false;

  const text = ctx.message?.text?.trim() || "";
  const doc = ctx.message?.document;
  const cancelKb = new InlineKeyboard().text("❌ Batal", "adm_cancel_state").danger();

  switch (userState.state) {
    case "ADM_ADD_PRODUCT": {
      if (!text) {
        await ctx.reply("⚠️ Kirim teks dengan format: <code>Nama Produk | Harga | Deskripsi</code>", {
          parse_mode: "HTML",
          reply_markup: cancelKb,
        });
        return true;
      }
      const parts = text.split("|");
      if (parts.length < 2) {
        await ctx.reply(
          "⚠️ Format kurang lengkap.\nGunakan tanda <code>|</code>:\n<code>Nama Produk | Harga | Deskripsi (opsional)</code>\n\nContoh:\n<code>Cookie Premium | 3500 | Garansi login 1x24 jam</code>",
          { parse_mode: "HTML", reply_markup: cancelKb }
        );
        return true;
      }
      const name = parts[0].trim();
      const price = Number(parts[1].replace(/[^\d]/g, ""));
      const desc = parts.slice(2).join("|").trim() || null;
      const deliveryType: DeliveryType =
        userState.payload?.delivery_type === "MANUAL" ? "MANUAL" : "AUTO_TXT";

      if (!name || !Number.isSafeInteger(price) || price <= 0) {
        await ctx.reply("⚠️ Nama produk tidak boleh kosong dan harga harus berupa angka > 0.", {
          reply_markup: cancelKb,
        });
        return true;
      }

      try {
        const created = await addProductRecord(name, price, desc, deliveryType);
        await clearUserState(ctx.from.id);
        const kb = new InlineKeyboard()
          .text("📦 Isi Stok Produk Ini", `adm_stock_prod_${created.id}`).success()
          .row()
          .text("➕ Tambah Produk Lain", "adm_add_prod").primary()
          .text("⚙️ Panel Admin", "adm_panel");

        await ctx.reply(
          "✅ <b>PRODUK BERHASIL DITAMBAHKAN!</b>\n" +
            "━━━━━━━━━━━━━━━━━━━━━━\n" +
            `🆔 <b>ID:</b> #${created.id}\n` +
            `📦 <b>Nama:</b> ${escapeHtml(created.name)}\n` +
            `💵 <b>Harga:</b> ${formatRupiah(created.price)}\n` +
            `🚚 <b>Tipe:</b> ${deliveryType === "MANUAL" ? "🤝 Manual Admin" : "📄 Otomatis .txt"}\n` +
            `📝 <b>Deskripsi:</b> ${escapeHtml(created.description || "-")}\n` +
            `📊 <b>Stok Awal:</b> 0 item`,
          { parse_mode: "HTML", reply_markup: kb }
        );
      } catch (err: any) {
        await ctx.reply(`❌ Gagal menambah produk: ${escapeHtml(err.message)}`, { parse_mode: "HTML" });
      }
      return true;
    }

    case "ADM_ADD_STOCK_TXT": {
      const productId = Number(userState.payload?.product_id);
      const product = await getProductById(productId);
      if (!product || !product.is_active) {
        await clearUserState(ctx.from.id);
        await ctx.reply("⚠️ Produk tidak ditemukan.");
        return true;
      }

      let rawContent = text;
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
        await ctx.reply("⚠️ Kirim baris teks stok (1 baris = 1 item) atau upload file <b>.txt</b>.", {
          parse_mode: "HTML",
          reply_markup: cancelKb,
        });
        return true;
      }

      try {
        const lines = rawContent.split(/\r?\n/);
        const { added, totalStock, extractedUserIds } = await insertStockLines(product.id, lines);
        await clearUserState(ctx.from.id);

        const restockNotifyOn = await getRestockNotifyEnabled();
        const kb = new InlineKeyboard()
          .text("📦 Tambah Stok Lagi", `adm_stock_prod_${product.id}`).primary()
          .text("⚙️ Panel Admin", "adm_panel");

        if (!restockNotifyOn && added > 0) {
          kb.row().text("📣 Kirim Notif Stok Ini Sekarang", `adm_notify_restock_${product.id}_${added}`).success();
        }

        await ctx.reply(
          "✅ <b>STOK BERHASIL DITAMBAHKAN!</b>\n" +
            "━━━━━━━━━━━━━━━━━━━━━━\n" +
            `📦 <b>Produk:</b> ${escapeHtml(product.name)} (#${product.id})\n` +
            `➕ <b>Ditambahkan:</b> ${added} item\n` +
            `📊 <b>Total Stok Aktif Sekarang:</b> <b>${totalStock} item</b>` +
            summarizeUserIds(extractedUserIds) +
            `\n🔔 <b>Notif Otomatis:</b> ${restockNotifyOn ? "ON (sedang mengirim ke user...)" : "OFF"}`,
          { parse_mode: "HTML", reply_markup: kb }
        );

        if (restockNotifyOn && added > 0) {
          await dispatchRestockBroadcast(bot, ctx, product, added, totalStock);
        }
      } catch (err: any) {
        await ctx.reply(`❌ Gagal menambah stok: ${escapeHtml(err.message)}`, {
          parse_mode: "HTML",
          reply_markup: cancelKb,
        });
      }
      return true;
    }

    case "ADM_ADD_STOCK_MANUAL": {
      const productId = Number(userState.payload?.product_id);
      const product = await getProductById(productId);
      if (!product || !product.is_active) {
        await clearUserState(ctx.from.id);
        await ctx.reply("⚠️ Produk tidak ditemukan.");
        return true;
      }

      const trimmed = text.replace(/\s+/g, "");
      let newStock: number;
      if (/^\+\d+$/.test(trimmed)) {
        newStock = product.stock + Number(trimmed.slice(1));
      } else if (/^-\d+$/.test(trimmed)) {
        newStock = Math.max(0, product.stock - Number(trimmed.slice(1)));
      } else if (/^\d+$/.test(trimmed)) {
        newStock = Number(trimmed);
      } else {
        await ctx.reply(
          "⚠️ Format angka tidak valid.\nKetik angka langsung untuk mengatur stok (misal <code>10</code>), atau <code>+5</code> untuk menambah 5 stok.",
          { parse_mode: "HTML", reply_markup: cancelKb }
        );
        return true;
      }

      await supabase.from("products").update({ stock: newStock }).eq("id", product.id);
      await clearUserState(ctx.from.id);

      const addedManual = Math.max(0, newStock - product.stock);
      const restockNotifyOn = await getRestockNotifyEnabled();

      const kb = new InlineKeyboard()
        .text("📦 Ubah Stok Lagi", `adm_stock_prod_${product.id}`).primary()
        .text("⚙️ Panel Admin", "adm_panel");

      if (!restockNotifyOn && addedManual > 0) {
        kb.row().text("📣 Kirim Notif Stok Ini Sekarang", `adm_notify_restock_${product.id}_${addedManual}`).success();
      }

      await ctx.reply(
        "✅ <b>STOK MANUAL DIPERBARUI!</b>\n" +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          `📦 <b>Produk:</b> ${escapeHtml(product.name)} (#${product.id})\n` +
          `📊 <b>Stok Sebelumnya:</b> ${product.stock} item\n` +
          `📊 <b>Stok Sekarang:</b> <b>${newStock} item</b>` +
          (addedManual > 0
            ? `\n🔔 <b>Notif Otomatis:</b> ${restockNotifyOn ? "ON (sedang mengirim ke user...)" : "OFF"}`
            : ""),
        { parse_mode: "HTML", reply_markup: kb }
      );

      if (restockNotifyOn && addedManual > 0) {
        await dispatchRestockBroadcast(bot, ctx, product, addedManual, newStock);
      }
      return true;
    }

    case "ADM_EDIT_DESC": {
      const productId = Number(userState.payload?.product_id);
      if (!text) {
        await ctx.reply("⚠️ Silakan kirim teks deskripsi baru (atau ketik <code>-</code> untuk mengosongkan).", {
          parse_mode: "HTML",
          reply_markup: cancelKb,
        });
        return true;
      }
      const newDesc = text === "-" ? null : text;
      await supabase.from("products").update({ description: newDesc }).eq("id", productId);
      await clearUserState(ctx.from.id);
      await ctx.reply("✅ <b>Deskripsi produk berhasil diperbarui!</b>", { parse_mode: "HTML" });
      await showEditProductDetail(ctx, productId, false);
      return true;
    }

    case "ADM_EDIT_PRICE": {
      const productId = Number(userState.payload?.product_id);
      const newPrice = Number(text.replace(/[^\d]/g, ""));
      if (!Number.isSafeInteger(newPrice) || newPrice <= 0) {
        await ctx.reply("⚠️ Masukkan angka harga yang valid (contoh: <code>5000</code>).", {
          parse_mode: "HTML",
          reply_markup: cancelKb,
        });
        return true;
      }
      await supabase.from("products").update({ price: newPrice }).eq("id", productId);
      await clearUserState(ctx.from.id);
      await ctx.reply(`✅ <b>Harga produk diperbarui menjadi ${formatRupiah(newPrice)}!</b>`, {
        parse_mode: "HTML",
      });
      await showEditProductDetail(ctx, productId, false);
      return true;
    }

    case "ADM_EDIT_NAME": {
      const productId = Number(userState.payload?.product_id);
      if (!text || text.length < 2) {
        await ctx.reply("⚠️ Masukkan nama produk yang valid.", { reply_markup: cancelKb });
        return true;
      }
      await supabase.from("products").update({ name: text }).eq("id", productId);
      await clearUserState(ctx.from.id);
      await ctx.reply(`✅ <b>Nama produk diperbarui menjadi ${escapeHtml(text)}!</b>`, {
        parse_mode: "HTML",
      });
      await showEditProductDetail(ctx, productId, false);
      return true;
    }

    case "ADM_ADD_SALDO": {
      const tokens = text.split(/\s+/);
      if (tokens.length < 2) {
        await ctx.reply(
          "⚠️ Format kurang lengkap.\nGunakan: <code>&lt;ID_Telegram&gt; &lt;Nominal&gt; [Catatan opsional]</code>\n\nContoh:\n<code>987654321 15000 Kompensasi kendala</code>",
          { parse_mode: "HTML", reply_markup: cancelKb }
        );
        return true;
      }
      const targetUserId = Number(tokens[0].replace(/[^\d]/g, ""));
      const amount = Number(tokens[1].replace(/[^\d]/g, ""));
      const note = tokens.slice(2).join(" ");

      if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0 || !Number.isSafeInteger(amount) || amount <= 0) {
        await ctx.reply("⚠️ ID Telegram dan nominal harus berupa angka valid > 0.", {
          reply_markup: cancelKb,
        });
        return true;
      }

      const ok = await executeAddUserBalance(bot, ctx, targetUserId, amount, note);
      if (ok) {
        await clearUserState(ctx.from.id);
      }
      return true;
    }

    case "ADM_REDUCE_STOCK_QTY": {
      const productId = Number(userState.payload?.product_id);
      const product = await getProductById(productId);
      if (!product || !product.is_active) {
        await clearUserState(ctx.from.id);
        await ctx.reply("⚠️ Produk tidak ditemukan.");
        return true;
      }

      const qty = Number(text.replace(/[^\d]/g, ""));
      if (!Number.isSafeInteger(qty) || qty <= 0) {
        await ctx.reply("⚠️ Masukkan angka jumlah stok yang ingin dikurangi (contoh: <code>5</code>).", {
          parse_mode: "HTML",
          reply_markup: cancelKb,
        });
        return true;
      }

      try {
        const { removed, remaining } = await reduceProductStock(product.id, qty);
        await clearUserState(ctx.from.id);

        const kb = new InlineKeyboard()
          .text("📉 Kelola Stok Ini Lagi", `adm_del_stock_prod_${product.id}`).primary()
          .row()
          .text("⚙️ Panel Admin", "adm_panel");

        await ctx.reply(
          "✅ <b>STOK BERHASIL DIKURANGI!</b>\n" +
            "━━━━━━━━━━━━━━━━━━━━━━\n" +
            `📦 <b>Produk:</b> ${escapeHtml(product.name)} (#${product.id})\n` +
            `➖ <b>Stok Dihapus:</b> ${removed} item\n` +
            `📊 <b>Sisa Stok Sekarang:</b> <b>${remaining} item</b>`,
          { parse_mode: "HTML", reply_markup: kb }
        );
      } catch (err: any) {
        await ctx.reply(`❌ Gagal mengurangi stok: ${escapeHtml(err.message)}`, {
          parse_mode: "HTML",
          reply_markup: cancelKb,
        });
      }
      return true;
    }

    case "ADM_DEL_STOCK_KEYWORD": {
      const productId = Number(userState.payload?.product_id);
      const product = await getProductById(productId);
      if (!product || !product.is_active) {
        await clearUserState(ctx.from.id);
        await ctx.reply("⚠️ Produk tidak ditemukan.");
        return true;
      }

      if (!text || text.length < 2) {
        await ctx.reply("⚠️ Masukkan minimal 2 karakter kata kunci (contoh: email atau potongan teks stok).", {
          reply_markup: cancelKb,
        });
        return true;
      }

      try {
        const { removed, remaining } = await deleteStockByKeyword(product.id, text);
        await clearUserState(ctx.from.id);

        const kb = new InlineKeyboard()
          .text("🔍 Hapus Kata Kunci Lain", `adm_del_stock_kw_${product.id}`).primary()
          .row()
          .text("⚙️ Panel Admin", "adm_panel");

        await ctx.reply(
          removed > 0
            ? "✅ <b>STOK COCOK BERHASIL DIHAPUS!</b>\n" +
                "━━━━━━━━━━━━━━━━━━━━━━\n" +
                `📦 <b>Produk:</b> ${escapeHtml(product.name)} (#${product.id})\n` +
                `🔍 <b>Kata Kunci:</b> <code>${escapeHtml(text)}</code>\n` +
                `🗑️ <b>Jumlah Dihapus:</b> ${removed} item\n` +
                `📊 <b>Sisa Stok Sekarang:</b> <b>${remaining} item</b>`
            : `ℹ️ Tidak ditemukan stok belum terjual di <b>${escapeHtml(product.name)}</b> yang mengandung <code>${escapeHtml(text)}</code>.`,
          { parse_mode: "HTML", reply_markup: kb }
        );
      } catch (err: any) {
        await ctx.reply(`❌ Gagal menghapus stok: ${escapeHtml(err.message)}`, {
          parse_mode: "HTML",
          reply_markup: cancelKb,
        });
      }
      return true;
    }

    case "ADM_BROADCAST": {
      if (!text) {
        await ctx.reply("⚠️ Silakan ketik pesan pengumuman yang ingin di-broadcast.", {
          reply_markup: cancelKb,
        });
        return true;
      }

      const { count: totalUsers } = await supabase
        .from("users")
        .select("*", { count: "exact", head: true })
        .gt("user_id", 0);

      const targetCount = totalUsers || 0;
      await setUserState(ctx.from.id, "ADM_BROADCAST_CONFIRM", {
        message: text,
        last_user_id: 0,
        total_target: targetCount,
        total_sent: 0,
        total_failed: 0,
        total_processed: 0,
      });

      const kb = new InlineKeyboard()
        .text("🚀 Kirim ke Semua User", "adm_bc_send").success()
        .row()
        .text("❌ Batal", "adm_cancel_state").danger();

      const infoBatch =
        targetCount > 800
          ? `\nℹ️ <i>Karena target &gt; 800 user, pengiriman akan dibagi aman per 800 user per tahap.</i>\n`
          : "\n";

      await ctx.reply(
        "📢 <b>PRATINJAU BROADCAST</b>\n" +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          `${escapeHtml(text)}\n` +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          `👥 <b>Target Penerima:</b> ${targetCount.toLocaleString("id-ID")} pengguna` +
          infoBatch +
          "Yakin ingin mengirim pengumuman ini?",
        { parse_mode: "HTML", reply_markup: kb }
      );
      return true;
    }

    default:
      return false;
  }
}

export function registerAdminHandlers(bot: Bot): void {
  // ==================== COMMANDS CEPAT ADMIN ====================
  bot.command("admin", async (ctx) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) return ctx.reply("⛔ Akses ditolak.");
    await clearUserState(ctx.from.id);
    await showAdminPanel(ctx, false);
  });

  bot.command("tambahproduk", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ Akses ditolak.");
    const arg = (ctx.match || "").trim();
    if (!arg || !arg.includes("|")) {
      return ctx.reply(
        "➕ <b>FORMAT TAMBAH PRODUK CEPAT</b>\n\n" +
          "<code>/tambahproduk Nama Produk | Harga | Deskripsi</code>\n\n" +
          "Contoh:\n<code>/tambahproduk Cookie VIP | 4000 | Fresh login bergaransi</code>",
        { parse_mode: "HTML" }
      );
    }
    const parts = arg.split("|");
    const name = parts[0].trim();
    const price = Number(parts[1].replace(/[^\d]/g, ""));
    const desc = parts.slice(2).join("|").trim() || null;
    if (!name || !Number.isSafeInteger(price) || price <= 0) {
      return ctx.reply("⚠️ Nama tidak boleh kosong dan harga harus angka > 0.");
    }
    try {
      const created = await addProductRecord(name, price, desc, "AUTO_TXT");
      await ctx.reply(
        `✅ Produk <b>${escapeHtml(created.name)}</b> (#${created.id}) harga <b>${formatRupiah(created.price)}</b> berhasil ditambahkan!`,
        { parse_mode: "HTML" }
      );
    } catch (err: any) {
      await ctx.reply(`❌ Gagal: ${escapeHtml(err.message)}`, { parse_mode: "HTML" });
    }
  });

  bot.command("tambahstok", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ Akses ditolak.");
    const fullText = ctx.message?.text || "";
    const firstNewline = fullText.indexOf("\n");
    if (firstNewline === -1) {
      return ctx.reply(
        "📦 <b>FORMAT TAMBAH STOK CEPAT</b>\n\n" +
          "<code>/tambahstok &lt;ID_Produk&gt;\nakun1@mail.com:pass1\nakun2@mail.com:pass2</code>\n\n" +
          "Atau kirim file <b>.txt</b> dengan caption <code>/tambahstok &lt;ID_Produk&gt;</code>, atau gunakan <b>⚙️ Panel Admin → 📦 Tambah Stok</b>.",
        { parse_mode: "HTML" }
      );
    }
    const header = fullText.slice(0, firstNewline).trim();
    const productId = Number(header.split(/\s+/)[1]);
    const lines = fullText.slice(firstNewline + 1).split(/\r?\n/);

    const product = await getProductById(productId);
    if (!product || !product.is_active) {
      return ctx.reply("⚠️ Produk dengan ID tersebut tidak ditemukan.");
    }
    try {
      const { added, totalStock, extractedUserIds } = await insertStockLines(product.id, lines);
      const restockNotifyOn = await getRestockNotifyEnabled();
      const kb = !restockNotifyOn && added > 0
        ? new InlineKeyboard().text("📣 Kirim Notif Stok Ini Sekarang", `adm_notify_restock_${product.id}_${added}`).success()
        : undefined;
      await ctx.reply(
        `✅ Berhasil tambah <b>${added} stok</b> ke <b>${escapeHtml(product.name)}</b>.\n📊 Total stok aktif sekarang: <b>${totalStock} item</b>.` +
          summarizeUserIds(extractedUserIds),
        { parse_mode: "HTML", reply_markup: kb }
      );
      if (restockNotifyOn && added > 0) {
        await dispatchRestockBroadcast(bot, ctx, product, added, totalStock);
      }
    } catch (err: any) {
      await ctx.reply(`❌ Gagal: ${escapeHtml(err.message)}`, { parse_mode: "HTML" });
    }
  });

  bot.command("setstok", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ Akses ditolak.");
    const args = (ctx.match || "").trim().split(/\s+/);
    const productId = Number(args[0]);
    const qty = Number(args[1]);
    if (!Number.isSafeInteger(productId) || !Number.isSafeInteger(qty) || qty < 0) {
      return ctx.reply("Format: <code>/setstok &lt;ID_Produk&gt; &lt;Jumlah&gt;</code>\nContoh: <code>/setstok 1 15</code>", {
        parse_mode: "HTML",
      });
    }
    const product = await getProductById(productId);
    if (!product || !product.is_active) {
      return ctx.reply("⚠️ Produk tidak ditemukan.");
    }
    await supabase.from("products").update({ stock: qty }).eq("id", product.id);
    await ctx.reply(`✅ Stok <b>${escapeHtml(product.name)}</b> diatur menjadi <b>${qty} item</b>.`, {
      parse_mode: "HTML",
    });
  });

  bot.command("kurangstok", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ Akses ditolak.");
    const args = (ctx.match || "").trim().split(/\s+/);
    const productId = Number(args[0]);
    const qty = Number(args[1]);
    if (!Number.isSafeInteger(productId) || !Number.isSafeInteger(qty) || qty <= 0) {
      return ctx.reply(
        "📉 <b>FORMAT KURANGI STOK CEPAT</b>\n\n" +
          "<code>/kurangstok &lt;ID_Produk&gt; &lt;Jumlah&gt;</code>\n" +
          "Contoh: <code>/kurangstok 4 5</code>",
        { parse_mode: "HTML" }
      );
    }
    try {
      const product = await getProductById(productId);
      if (!product || !product.is_active) return ctx.reply("⚠️ Produk tidak ditemukan.");
      const { removed, remaining } = await reduceProductStock(product.id, qty);
      await ctx.reply(
        `✅ Berhasil mengurangi <b>${removed} stok</b> dari <b>${escapeHtml(product.name)}</b>.\n📊 Sisa stok sekarang: <b>${remaining} item</b>.`,
        { parse_mode: "HTML" }
      );
    } catch (err: any) {
      await ctx.reply(`❌ Gagal: ${escapeHtml(err.message)}`, { parse_mode: "HTML" });
    }
  });

  bot.command("hapusstok", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ Akses ditolak.");
    const productId = Number((ctx.match || "").trim());
    if (!Number.isSafeInteger(productId) || productId <= 0) {
      return ctx.reply(
        "🧹 <b>FORMAT KOSONGKAN STOK</b>\n\n" +
          "<code>/hapusstok &lt;ID_Produk&gt;</code> atau buka <b>⚙️ Panel Admin → 📉 Kurangi / Hapus Stok</b>.",
        { parse_mode: "HTML" }
      );
    }
    await showClearStockConfirm(ctx, productId, false);
  });

  bot.command("hapusproduk", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ Akses ditolak.");
    const productId = Number((ctx.match || "").trim());
    if (!Number.isSafeInteger(productId) || productId <= 0) {
      return ctx.reply("Format: <code>/hapusproduk &lt;ID_Produk&gt;</code> atau buka <b>⚙️ Panel Admin → 🗑️ Hapus Produk</b>.", {
        parse_mode: "HTML",
      });
    }
    await showDeleteConfirm(ctx, productId, false);
  });

  bot.command("addsaldo", async (ctx) => {
    if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ Akses ditolak.");
    const args = (ctx.match || "").trim().split(/\s+/);
    if (args.length < 2) {
      return ctx.reply(
        "💳 <b>FORMAT TAMBAH SALDO USER</b>\n\n" +
          "<code>/addsaldo &lt;ID_Telegram&gt; &lt;Nominal&gt; [Catatan]</code>\n\n" +
          "Contoh:\n<code>/addsaldo 987654321 15000 Refund kendala</code>",
        { parse_mode: "HTML" }
      );
    }
    const targetUserId = Number(args[0].replace(/[^\d]/g, ""));
    const amount = Number(args[1].replace(/[^\d]/g, ""));
    const note = args.slice(2).join(" ");
    await executeAddUserBalance(bot, ctx, targetUserId, amount, note);
  });

  // Upload dokumen .txt langsung dengan caption /tambahstok <id>
  bot.on("message:document", async (ctx, next) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) return next();

    const caption = (ctx.message.caption || "").trim();
    const match = caption.match(/^\/tambahstok\s+(\d+)/i);
    if (match) {
      const productId = Number(match[1]);
      const product = await getProductById(productId);
      if (!product || !product.is_active) {
        await ctx.reply("⚠️ Produk tidak ditemukan.");
        return;
      }
      try {
        const content = await downloadTelegramTextFile(ctx.message.document.file_id, bot);
        const { added, totalStock, extractedUserIds } = await insertStockLines(product.id, content.split(/\r?\n/));
        const restockNotifyOn = await getRestockNotifyEnabled();
        const kb = !restockNotifyOn && added > 0
          ? new InlineKeyboard().text("📣 Kirim Notif Stok Ini Sekarang", `adm_notify_restock_${product.id}_${added}`).success()
          : undefined;
        await ctx.reply(
          `✅ File berhasil dibaca! Ditambahkan <b>${added} stok</b> ke <b>${escapeHtml(product.name)}</b>.\n📊 Total stok sekarang: <b>${totalStock} item</b>.` +
            summarizeUserIds(extractedUserIds),
          { parse_mode: "HTML", reply_markup: kb }
        );
        if (restockNotifyOn && added > 0) {
          await dispatchRestockBroadcast(bot, ctx, product, added, totalStock);
        }
      } catch (err: any) {
        await ctx.reply(`❌ Gagal memproses file: ${escapeHtml(err.message)}`, { parse_mode: "HTML" });
      }
      return;
    }

    return next();
  });

  // ==================== CALLBACKS PANEL ADMIN ====================
  bot.callbackQuery("adm_panel", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    await clearUserState(ctx.from.id);
    await showAdminPanel(ctx, true);
  });

  bot.callbackQuery("adm_cancel_state", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery({ text: "Dibatalkan." });
    } catch {}
    await clearUserState(ctx.from.id);
    await showAdminPanel(ctx, true);
  });

  bot.callbackQuery("adm_list_prod", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    const products = await getActiveProducts();
    let text = "📋 <b>DAFTAR PRODUK AKTIF</b>\n━━━━━━━━━━━━━━━━━━━━━━\n";
    if (products.length === 0) {
      text += "Belum ada produk aktif.\n";
    } else {
      for (const p of products) {
        const icon = p.stock > 0 ? "🟢" : "🔴";
        const tipe = p.delivery_type === "MANUAL" ? "Manual" : "Auto .txt";
        text += `${icon} <b>#${p.id} ${escapeHtml(p.name)}</b>\n`;
        text += `   💵 ${formatRupiah(p.price)} • 📊 Stok: <b>${p.stock}</b> • 🚚 ${tipe}\n`;
        if (p.description) {
          const shortDesc = p.description.length > 60 ? p.description.slice(0, 60) + "..." : p.description;
          text += `   📝 <i>${escapeHtml(shortDesc)}</i>\n`;
        }
        text += "\n";
      }
    }
    const kb = new InlineKeyboard()
      .text("➕ Tambah Produk", "adm_add_prod").success()
      .text("📦 Tambah Stok", "adm_add_stock_list").primary()
      .row()
      .text("⚙️ Kembali ke Panel", "adm_panel");
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb });
  });

  // --- Tambah Produk ---
  bot.callbackQuery("adm_add_prod", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    const kb = new InlineKeyboard()
      .text("📄 Otomatis File .txt (Akun/Cookie/FP)", "adm_add_prod_type_AUTO_TXT").primary()
      .row()
      .text("🤝 Manual via Admin (Slot/Jasa)", "adm_add_prod_type_MANUAL").primary()
      .row()
      .text("🔙 Kembali", "adm_panel");

    await ctx.editMessageText(
      "➕ <b>TAMBAH PRODUK BARU</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Pilih tipe pengiriman produk ini:\n\n" +
        "• <b>📄 Otomatis File .txt</b>: Stok diinput baris per baris / file `.txt`, otomatis terkirim saat pembeli lunas.\n" +
        "• <b>🤝 Manual via Admin</b>: Stok berupa angka (seperti Slot Tumbal), pembeli diarahkan klaim ke admin.",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^adm_add_prod_type_(AUTO_TXT|MANUAL)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    const deliveryType = ctx.match[1] as DeliveryType;
    await setUserState(ctx.from.id, "ADM_ADD_PRODUCT", { delivery_type: deliveryType });

    const kb = new InlineKeyboard().text("❌ Batal", "adm_cancel_state").danger();
    await ctx.editMessageText(
      `➕ <b>TAMBAH PRODUK (${deliveryType === "MANUAL" ? "MANUAL" : "AUTO .TXT"})</b>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Kirim detail produk dalam 1 pesan dengan format:\n" +
        "<code>Nama Produk | Harga | Deskripsi (opsional)</code>\n\n" +
        "<b>Contoh:</b>\n" +
        "<code>Cookie Premium | 3500 | Akun fresh garansi login 1x24 jam</code>",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  // --- Tambah Stok ---
  bot.callbackQuery("adm_add_stock_list", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    const products = await getActiveProducts();
    const kb = new InlineKeyboard();
    for (const p of products) {
      const badge = p.delivery_type === "MANUAL" ? "🤝" : "📄";
      kb.text(`${badge} #${p.id} ${p.name} (Stok: ${p.stock})`, `adm_stock_prod_${p.id}`).primary().row();
    }
    kb.text("🔙 Kembali ke Panel", "adm_panel");

    await ctx.editMessageText(
      "📦 <b>TAMBAH STOK PRODUK</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Pilih produk yang ingin diisi/diubah stoknya:",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^adm_stock_prod_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    const productId = Number(ctx.match[1]);
    const product = await getProductById(productId);
    if (!product || !product.is_active) {
      return ctx.answerCallbackQuery({ text: "Produk tidak ditemukan.", show_alert: true });
    }
    try {
      await ctx.answerCallbackQuery();
    } catch {}

    const kb = new InlineKeyboard().text("❌ Batal", "adm_cancel_state").danger();

    if (product.delivery_type === "MANUAL") {
      await setUserState(ctx.from.id, "ADM_ADD_STOCK_MANUAL", { product_id: product.id });
      await ctx.editMessageText(
        `📦 <b>ATUR STOK MANUAL: ${escapeHtml(product.name)}</b>\n` +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          `📊 <b>Stok Saat Ini:</b> ${product.stock} item\n\n` +
          "Silakan ketik:\n" +
          "• <code>+10</code> → untuk <b>menambah</b> 10 stok\n" +
          "• <code>-2</code> → untuk <b>mengurangi</b> 2 stok\n" +
          "• <code>25</code> → untuk <b>mengatur</b> stok menjadi 25",
        { parse_mode: "HTML", reply_markup: kb }
      );
      return;
    }

    await setUserState(ctx.from.id, "ADM_ADD_STOCK_TXT", { product_id: product.id });
    await ctx.editMessageText(
      `📦 <b>TAMBAH STOK: ${escapeHtml(product.name)}</b>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `📊 <b>Stok Saat Ini:</b> ${product.stock} item\n\n` +
        "Kirim stok dengan salah satu cara:\n" +
        "1. <b>Paste teks langsung</b> (1 baris = 1 item akun/cookie)\n" +
        "2. <b>Upload file .txt</b> langsung ke chat ini\n\n" +
        "<i>Stok akan langsung tersimpan ke database dan angka katalog otomatis ter-update!</i>",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  // --- Kurangi / Hapus Stok ---
  bot.callbackQuery("adm_del_stock_list", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    const products = await getActiveProducts();
    const kb = new InlineKeyboard();
    for (const p of products) {
      const badge = p.delivery_type === "MANUAL" ? "🤝" : "📄";
      const label = `${badge} #${p.id} ${p.name} (Stok: ${p.stock})`;
      if (p.stock > 0) {
        kb.text(label, `adm_del_stock_prod_${p.id}`).primary().row();
      } else {
        kb.text(`${label} [HABIS]`, `adm_del_stock_prod_${p.id}`).row();
      }
    }
    kb.text("🔙 Kembali ke Panel", "adm_panel");

    await ctx.editMessageText(
      "📉 <b>KURANGI / HAPUS STOK PRODUK</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Pilih produk yang ingin dikurangi atau dikosongkan stoknya:",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^adm_del_stock_prod_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    await showReduceStockOptions(ctx, Number(ctx.match[1]), true);
  });

  bot.callbackQuery(/^adm_reduce_qty_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    const productId = Number(ctx.match[1]);
    const product = await getProductById(productId);
    if (!product || !product.is_active) {
      return ctx.answerCallbackQuery({ text: "Produk tidak ditemukan.", show_alert: true });
    }
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    await setUserState(ctx.from.id, "ADM_REDUCE_STOCK_QTY", { product_id: product.id });
    const kb = new InlineKeyboard().text("❌ Batal", "adm_cancel_state").danger();
    await ctx.editMessageText(
      `➖ <b>KURANGI STOK: ${escapeHtml(product.name)}</b>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `📊 <b>Stok Saat Ini:</b> ${product.stock} item\n\n` +
        "Ketik jumlah stok yang ingin dikurangi/dihapus (contoh: <code>5</code>):\n" +
        "<i>Sistem akan menghapus item stok terbaru yang belum terjual dan otomatis menyinkronkan jumlah stok.</i>",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^adm_del_stock_kw_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    const productId = Number(ctx.match[1]);
    const product = await getProductById(productId);
    if (!product || !product.is_active) {
      return ctx.answerCallbackQuery({ text: "Produk tidak ditemukan.", show_alert: true });
    }
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    await setUserState(ctx.from.id, "ADM_DEL_STOCK_KEYWORD", { product_id: product.id });
    const kb = new InlineKeyboard().text("❌ Batal", "adm_cancel_state").danger();
    await ctx.editMessageText(
      `🔍 <b>HAPUS STOK VIA KATA KUNCI: ${escapeHtml(product.name)}</b>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Ketik potongan teks / email / username yang ada pada baris stok yang ingin dihapus.\n\n" +
        "<i>Semua baris stok belum terjual yang cocok akan langsung dihapus & jumlah stok otomatis diperbarui.</i>",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^adm_clear_stock_confirm_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    await showClearStockConfirm(ctx, Number(ctx.match[1]), true);
  });

  bot.callbackQuery(/^adm_clear_stock_exec_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    const productId = Number(ctx.match[1]);
    const product = await getProductById(productId);
    if (!product || !product.is_active) {
      return ctx.answerCallbackQuery({ text: "Produk tidak ditemukan.", show_alert: true });
    }
    try {
      await ctx.answerCallbackQuery({ text: "Mengosongkan stok..." });
    } catch {}

    const { removed } = await clearAllProductStock(product.id);
    const kb = new InlineKeyboard()
      .text("📦 Isi Stok Lagi", `adm_stock_prod_${product.id}`).success()
      .row()
      .text("📉 Kelola Stok Lain", "adm_del_stock_list").primary()
      .text("⚙️ Panel Admin", "adm_panel");

    await ctx.editMessageText(
      `✅ <b>Semua stok "${escapeHtml(product.name)}" berhasil dikosongkan!</b>\n` +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `🗑️ <b>Dihapus:</b> ${removed} item\n` +
        `📊 <b>Stok Sekarang:</b> <b>0 item [HABIS]</b>`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  // --- Edit Produk (Nama, Harga, Deskripsi, Tipe) ---
  bot.callbackQuery("adm_edit_prod_list", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    const products = await getActiveProducts();
    const kb = new InlineKeyboard();
    for (const p of products) {
      kb.text(`✏️ #${p.id} ${p.name} - ${formatRupiah(p.price)}`, `adm_edit_prod_${p.id}`).primary().row();
    }
    kb.text("🔙 Kembali ke Panel", "adm_panel");

    await ctx.editMessageText(
      "✏️ <b>EDIT PRODUK & DESKRIPSI</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Pilih produk yang ingin diubah deskripsi, harga, nama, atau tipenya:",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^adm_edit_prod_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    await showEditProductDetail(ctx, Number(ctx.match[1]), true);
  });

  bot.callbackQuery(/^adm_edit_desc_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    const productId = Number(ctx.match[1]);
    await setUserState(ctx.from.id, "ADM_EDIT_DESC", { product_id: productId });
    const kb = new InlineKeyboard().text("❌ Batal", "adm_cancel_state").danger();
    await ctx.editMessageText(
      "📝 <b>EDIT DESKRIPSI PRODUK</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Kirim teks deskripsi baru (boleh multi-baris, akan tampil kepada pembeli sebelum checkout).\n\n" +
        "<i>Ketik <code>-</code> jika ingin mengosongkan deskripsi.</i>",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^adm_edit_price_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    const productId = Number(ctx.match[1]);
    await setUserState(ctx.from.id, "ADM_EDIT_PRICE", { product_id: productId });
    const kb = new InlineKeyboard().text("❌ Batal", "adm_cancel_state").danger();
    await ctx.editMessageText(
      "💵 <b>EDIT HARGA PRODUK</b>\n━━━━━━━━━━━━━━━━━━━━━━\nKetik harga baru dalam angka (contoh: <code>5000</code>):",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^adm_edit_name_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    const productId = Number(ctx.match[1]);
    await setUserState(ctx.from.id, "ADM_EDIT_NAME", { product_id: productId });
    const kb = new InlineKeyboard().text("❌ Batal", "adm_cancel_state").danger();
    await ctx.editMessageText(
      "🏷️ <b>EDIT NAMA PRODUK</b>\n━━━━━━━━━━━━━━━━━━━━━━\nKetik nama produk baru:",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^adm_toggle_type_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    const productId = Number(ctx.match[1]);
    const product = await getProductById(productId);
    if (!product) return ctx.answerCallbackQuery({ text: "Produk tidak ditemukan.", show_alert: true });

    const nextType: DeliveryType = product.delivery_type === "MANUAL" ? "AUTO_TXT" : "MANUAL";
    await supabase.from("products").update({ delivery_type: nextType }).eq("id", productId);
    try {
      await ctx.answerCallbackQuery({ text: `Tipe diubah ke ${nextType}` });
    } catch {}
    await showEditProductDetail(ctx, productId, true);
  });

  // --- Hapus Produk ---
  bot.callbackQuery("adm_del_prod_list", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    const products = await getActiveProducts();
    const kb = new InlineKeyboard();
    for (const p of products) {
      const status = p.stock > 0 ? `Stok: ${p.stock}` : "HABIS";
      kb.text(`🗑️ #${p.id} ${p.name} [${status}]`, `adm_del_confirm_${p.id}`).danger().row();
    }
    kb.text("🔙 Kembali ke Panel", "adm_panel");

    await ctx.editMessageText(
      "🗑️ <b>HAPUS NAMA PRODUK</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Pilih produk yang ingin dihapus (baik yang stoknya habis maupun yang masih ada stok):",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery(/^adm_del_confirm_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    await showDeleteConfirm(ctx, Number(ctx.match[1]), true);
  });

  bot.callbackQuery(/^adm_del_exec_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    const productId = Number(ctx.match[1]);
    const product = await getProductById(productId);
    if (!product) return ctx.answerCallbackQuery({ text: "Produk tidak ditemukan.", show_alert: true });

    try {
      await ctx.answerCallbackQuery({ text: "Menghapus produk..." });
    } catch {}

    // Soft delete produk + bersihkan sisa stok yang belum terpakai (riwayat transaksi lama tetap aman!)
    await supabase
      .from("product_stocks")
      .delete()
      .eq("product_id", productId)
      .eq("is_used", false);

    await supabase
      .from("products")
      .update({
        is_active: false,
        stock: 0,
        deleted_at: new Date().toISOString(),
      })
      .eq("id", productId);

    const kb = new InlineKeyboard()
      .text("🗑️ Hapus Produk Lain", "adm_del_prod_list").danger()
      .row()
      .text("⚙️ Kembali ke Panel", "adm_panel").primary();

    await ctx.editMessageText(
      `✅ <b>Produk "${escapeHtml(product.name)}" (#${product.id}) berhasil dihapus!</b>\n\n` +
        "Produk sudah dihilangkan dari katalog & sisa stok belum terpakai telah dibersihkan.",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  // --- Tambah Saldo User ---
  bot.callbackQuery("adm_add_saldo", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    await setUserState(ctx.from.id, "ADM_ADD_SALDO");
    const kb = new InlineKeyboard().text("❌ Batal", "adm_cancel_state").danger();
    await ctx.editMessageText(
      "💳 <b>TAMBAH SALDO KE ID TELEGRAM USER</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Kirim dengan format:\n" +
        "<code>&lt;ID_Telegram&gt; &lt;Nominal&gt; [Catatan opsional]</code>\n\n" +
        "<b>Contoh:</b>\n" +
        "<code>987654321 15000 Refund kendala</code>\n\n" +
        "<i>Saldo langsung masuk dan pembeli otomatis mendapat notifikasi!</i>",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  // --- Toggle ON/OFF Notifikasi Stok Masuk ---
  bot.callbackQuery("adm_toggle_restock_notif", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    const current = await getRestockNotifyEnabled();
    const nextVal = !current;
    await setRestockNotifyEnabled(nextVal);
    try {
      await ctx.answerCallbackQuery({
        text: nextVal
          ? "🔔 Notifikasi Stok Masuk: ON (otomatis kirim ke semua user)"
          : "🔕 Notifikasi Stok Masuk: OFF (tambah stok tanpa notif ke user)",
        show_alert: true,
      });
    } catch {}
    await showAdminPanel(ctx, true);
  });

  bot.callbackQuery(/^adm_notify_restock_(\d+)_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    const productId = Number(ctx.match[1]);
    const addedQty = Number(ctx.match[2]);
    const product = await getProductById(productId);
    if (!product || !product.is_active) {
      return ctx.answerCallbackQuery({ text: "Produk tidak ditemukan.", show_alert: true });
    }
    try {
      await ctx.answerCallbackQuery({ text: "📣 Mengirim notifikasi stok masuk..." });
    } catch {}
    await dispatchRestockBroadcast(bot, ctx, product, addedQty, product.stock);
  });

  // --- Broadcast Hybrid (<= 800 langsung 1x klik, > 800 kursor batch per 800 user) ---
  async function executeBroadcastChunk(ctx: Context, expectedState: "ADM_BROADCAST_CONFIRM" | "ADM_BROADCAST_NEXT") {
    if (!ctx.from || !isAdmin(ctx.from.id)) {
      return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    }

    // Kunci atomik state agar klik ganda / retry webhook tidak kirim dobel
    const { data: locked } = await supabase
      .from("user_states")
      .update({ state: "ADM_BROADCAST_RUNNING", updated_at: new Date().toISOString() })
      .eq("user_id", ctx.from.id)
      .eq("state", expectedState)
      .select("payload")
      .maybeSingle();

    if (!locked || (!locked.payload?.message && !locked.payload?.raw_html)) {
      return ctx.answerCallbackQuery({
        text: "Sesi broadcast sudah berjalan atau berakhir.",
        show_alert: true,
      });
    }

    const payload = locked.payload as Record<string, any>;
    const rawHtml = payload.raw_html ? String(payload.raw_html) : null;
    const message = payload.message ? String(payload.message) : "";
    const restockProductId = payload.restock_product_id ? Number(payload.restock_product_id) : null;
    const restockProductName = payload.restock_product_name ? String(payload.restock_product_name) : null;
    const lastUserId = Number(payload.last_user_id || 0);
    const totalTarget = Number(payload.total_target || 0);
    let totalSent = Number(payload.total_sent || 0);
    let totalFailed = Number(payload.total_failed || 0);
    let totalProcessed = Number(payload.total_processed || 0);

    try {
      await ctx.answerCallbackQuery({ text: "🚀 Mengirim broadcast..." });
    } catch {}

    try {
      await ctx.editMessageText(
        "🚀 <b>Sedang mengirim broadcast...</b>\n" +
          `📊 Progress sebelumnya: ${totalProcessed.toLocaleString("id-ID")} / ${totalTarget.toLocaleString("id-ID")} user.\n` +
          "<i>Mohon tunggu sebentar, jangan tekan tombol lain dulu...</i>",
        { parse_mode: "HTML" }
      );
    } catch {}

    const { data: users } = await supabase
      .from("users")
      .select("user_id")
      .gt("user_id", lastUserId)
      .order("user_id", { ascending: true })
      .limit(BROADCAST_CHUNK_LIMIT);

    const ids = (users || []).map((u: any) => Number(u.user_id)).filter((id) => id > 0);

    const formatted =
      rawHtml ||
      "📢 <b>PENGUMUMAN TOKO TUMBAL</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `${escapeHtml(message)}\n` +
        "━━━━━━━━━━━━━━━━━━━━━━";

    const replyMarkup =
      restockProductId && restockProductName
        ? new InlineKeyboard().text(`🛒 Beli ${restockProductName}`, `detail_${restockProductId}`).primary()
        : undefined;

    let chunkSent = 0;
    let chunkFailed = 0;

    for (let i = 0; i < ids.length; i += BROADCAST_CONCURRENCY) {
      const batchStart = Date.now();
      const batch = ids.slice(i, i + BROADCAST_CONCURRENCY);
      const results = await Promise.all(
        batch.map((uid) => sendBroadcastMessageSafe(bot, uid, formatted, replyMarkup))
      );
      for (const ok of results) {
        if (ok) chunkSent++;
        else chunkFailed++;
      }

      // Jeda aman ~1 detik antar batch 25 user agar sesuai batas 30 pesan/detik Telegram
      if (i + BROADCAST_CONCURRENCY < ids.length) {
        const elapsed = Date.now() - batchStart;
        const waitMs = BROADCAST_BATCH_INTERVAL_MS - elapsed;
        if (waitMs > 0) await sleep(waitMs);
      }
    }

    const newLastUserId = ids.length > 0 ? ids[ids.length - 1] : lastUserId;
    totalSent += chunkSent;
    totalFailed += chunkFailed;
    totalProcessed += ids.length;

    const { count: remainingCount } = await supabase
      .from("users")
      .select("*", { count: "exact", head: true })
      .gt("user_id", newLastUserId);

    const remaining = remainingCount || 0;

    if (remaining > 0 && ids.length > 0) {
      await setUserState(ctx.from.id, "ADM_BROADCAST_NEXT", {
        ...(rawHtml ? { raw_html: rawHtml } : { message }),
        ...(restockProductId ? { restock_product_id: restockProductId, restock_product_name: restockProductName } : {}),
        last_user_id: newLastUserId,
        total_target: Math.max(totalTarget, totalProcessed + remaining),
        total_sent: totalSent,
        total_failed: totalFailed,
        total_processed: totalProcessed,
      });

      const nextChunkSize = Math.min(BROADCAST_CHUNK_LIMIT, remaining);
      const kb = new InlineKeyboard()
        .text(`▶️ Lanjut Kirim ${nextChunkSize} User Berikutnya`, "adm_bc_next").success()
        .row()
        .text("🛑 Hentikan Broadcast", "adm_cancel_state").danger();

      await ctx.editMessageText(
        "📊 <b>PROGRESS BROADCAST (TAHAP SELESAI)</b>\n" +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          `👥 <b>Sudah Diproses:</b> ${totalProcessed.toLocaleString("id-ID")} user\n` +
          `✅ <b>Berhasil Terkirim:</b> ${totalSent.toLocaleString("id-ID")}\n` +
          `❌ <b>Gagal / Bot Diblokir:</b> ${totalFailed.toLocaleString("id-ID")}\n` +
          `⏳ <b>Sisa Belum Dikirim:</b> <b>${remaining.toLocaleString("id-ID")} user</b>\n` +
          "━━━━━━━━━━━━━━━━━━━━━━\n" +
          "Tekan tombol hijau di bawah untuk melanjutkan tahap berikutnya (aman dari timeout & anti kirim dobel).",
        { parse_mode: "HTML", reply_markup: kb }
      );
      return;
    }

    await clearUserState(ctx.from.id);
    const kb = new InlineKeyboard().text("⚙️ Kembali ke Panel Admin", "adm_panel").primary();
    await ctx.editMessageText(
      "✅ <b>BROADCAST SELESAI 100%!</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        `👥 <b>Total Diproses:</b> ${totalProcessed.toLocaleString("id-ID")} pengguna\n` +
        `✅ <b>Berhasil Terkirim:</b> ${totalSent.toLocaleString("id-ID")}\n` +
        `❌ <b>Gagal / Bot Diblokir:</b> ${totalFailed.toLocaleString("id-ID")}`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  }

  bot.callbackQuery("adm_broadcast", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery({ text: "Khusus Admin!", show_alert: true });
    try {
      await ctx.answerCallbackQuery();
    } catch {}
    await setUserState(ctx.from.id, "ADM_BROADCAST");
    const kb = new InlineKeyboard().text("❌ Batal", "adm_cancel_state").danger();
    await ctx.editMessageText(
      "📢 <b>BROADCAST PENGUMUMAN</b>\n" +
        "━━━━━━━━━━━━━━━━━━━━━━\n" +
        "Ketik pesan pengumuman yang ingin dikirim ke seluruh pengguna bot (misal info restock produk).\n" +
        "Anda akan melihat pratinjau & jumlah target terlebih dahulu sebelum dikirim.",
      { parse_mode: "HTML", reply_markup: kb }
    );
  });

  bot.callbackQuery("adm_bc_send", async (ctx) => {
    await executeBroadcastChunk(ctx, "ADM_BROADCAST_CONFIRM");
  });

  bot.callbackQuery("adm_bc_next", async (ctx) => {
    await executeBroadcastChunk(ctx, "ADM_BROADCAST_NEXT");
  });
}
