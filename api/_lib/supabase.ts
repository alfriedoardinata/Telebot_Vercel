import { createClient } from "@supabase/supabase-js";
import { formatRupiah, SUPABASE_KEY, SUPABASE_URL } from "./config.js";

export const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

export type DeliveryType = "AUTO_TXT" | "MANUAL";

export interface Product {
  id: number;
  name: string;
  price: number;
  stock: number;
  description: string | null;
  is_active: boolean;
  delivery_type: DeliveryType;
  wholesale_min_qty: number | null;
  wholesale_price: number | null;
}

export interface OrderPricing {
  unitPrice: number;
  subtotal: number;
  isWholesale: boolean;
  savedAmount: number;
}

export function calculateOrderPricing(product: Product, quantity: number): OrderPricing {
  const minQty = product.wholesale_min_qty;
  const wPrice = product.wholesale_price;
  const isWholesale =
    typeof minQty === "number" &&
    minQty >= 2 &&
    typeof wPrice === "number" &&
    wPrice > 0 &&
    wPrice < product.price &&
    quantity >= minQty;

  const unitPrice = isWholesale ? wPrice! : product.price;
  const subtotal = unitPrice * quantity;
  const normalTotal = product.price * quantity;
  const savedAmount = Math.max(0, normalTotal - subtotal);

  return { unitPrice, subtotal, isWholesale, savedAmount };
}

export interface UserRecord {
  user_id: number;
  username: string | null;
  first_name: string | null;
  balance: number;
}

export interface UserState {
  user_id: number;
  state: string;
  payload: Record<string, any>;
}

function mapProductRow(p: any): Product {
  const minQty = p.wholesale_min_qty != null ? Number(p.wholesale_min_qty) : null;
  const wPrice = p.wholesale_price != null ? Number(p.wholesale_price) : null;
  return {
    id: Number(p.id),
    name: String(p.name),
    price: Number(p.price),
    stock: Number(p.stock || 0),
    description: p.description ?? null,
    is_active: p.is_active !== false,
    delivery_type: p.delivery_type === "MANUAL" || Number(p.id) === 1 ? "MANUAL" : "AUTO_TXT",
    wholesale_min_qty: minQty && minQty >= 2 ? minQty : null,
    wholesale_price: wPrice && wPrice > 0 ? wPrice : null,
  };
}

export async function ensureUser(from: {
  id: number;
  username?: string;
  first_name?: string;
}): Promise<UserRecord> {
  const { data, error } = await supabase
    .from("users")
    .upsert(
      {
        user_id: from.id,
        username: from.username || null,
        first_name: from.first_name || "User",
        updated_at: new Date().toISOString(),
      },
      { onConflict: "user_id" }
    )
    .select("user_id, username, first_name, balance")
    .single();

  if (error || !data) {
    return {
      user_id: from.id,
      username: from.username || null,
      first_name: from.first_name || "User",
      balance: 0,
    };
  }

  return {
    user_id: Number(data.user_id),
    username: data.username ?? null,
    first_name: data.first_name ?? "User",
    balance: Number(data.balance || 0),
  };
}

export async function getUserBalance(userId: number): Promise<number> {
  const { data } = await supabase
    .from("users")
    .select("balance")
    .eq("user_id", userId)
    .maybeSingle();
  return Number(data?.balance || 0);
}

export async function getActiveProducts(): Promise<Product[]> {
  const { data } = await supabase
    .from("products")
    .select("*")
    .eq("is_active", true)
    .order("id", { ascending: true });

  return (data || []).map(mapProductRow);
}

export async function getProductById(productId: number): Promise<Product | null> {
  const { data } = await supabase
    .from("products")
    .select("*")
    .eq("id", productId)
    .maybeSingle();

  if (!data) return null;
  return mapProductRow(data);
}

export async function setUserState(
  userId: number,
  state: string,
  payload: Record<string, any> = {}
): Promise<void> {
  const { error } = await supabase.from("user_states").upsert(
    {
      user_id: userId,
      state,
      payload,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" }
  );
  if (error) {
    console.error("setUserState error:", error);
  }
}

export async function getUserState(userId: number): Promise<UserState | null> {
  const { data, error } = await supabase
    .from("user_states")
    .select("user_id, state, payload")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    console.error("getUserState error:", error);
    return null;
  }
  if (!data) return null;
  return {
    user_id: Number(data.user_id),
    state: String(data.state),
    payload: (data.payload as Record<string, any>) || {},
  };
}

export async function clearUserState(userId: number): Promise<void> {
  await supabase.from("user_states").delete().eq("user_id", userId);
}

const BOT_SETTINGS_USER_ID = 0;
const SETTINGS_CACHE_TTL_MS = 30_000;
let cachedSettings: { payload: Record<string, any>; fetchedAt: number } | null = null;

async function getBotSettingsPayload(): Promise<Record<string, any>> {
  const now = Date.now();
  if (cachedSettings && now - cachedSettings.fetchedAt < SETTINGS_CACHE_TTL_MS) {
    return cachedSettings.payload;
  }

  const { data } = await supabase
    .from("user_states")
    .select("payload")
    .eq("user_id", BOT_SETTINGS_USER_ID)
    .maybeSingle();

  const payload = (data?.payload as Record<string, any>) || {};
  cachedSettings = { payload, fetchedAt: now };
  return payload;
}

async function patchBotSettingsPayload(patch: Record<string, any>): Promise<void> {
  const current = await getBotSettingsPayload();
  const nextPayload = { ...current, ...patch };
  cachedSettings = { payload: nextPayload, fetchedAt: Date.now() };
  await supabase.from("user_states").upsert(
    {
      user_id: BOT_SETTINGS_USER_ID,
      state: "BOT_SETTINGS",
      payload: nextPayload,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" }
  );
}

export async function getRestockNotifyEnabled(): Promise<boolean> {
  const payload = await getBotSettingsPayload();
  return payload.notify_restock !== false;
}

export async function setRestockNotifyEnabled(enabled: boolean): Promise<void> {
  await patchBotSettingsPayload({ notify_restock: enabled });
}

export async function getMaintenanceMode(): Promise<boolean> {
  const payload = await getBotSettingsPayload();
  return payload.maintenance_mode === true;
}

export async function setMaintenanceMode(enabled: boolean): Promise<void> {
  await patchBotSettingsPayload({ maintenance_mode: enabled });
}

export async function syncProductStock(productId: number): Promise<number> {
  const { data, error } = await supabase.rpc("sync_product_stock", {
    p_product_id: productId,
  });
  if (error) {
    const { count } = await supabase
      .from("product_stocks")
      .select("*", { count: "exact", head: true })
      .eq("product_id", productId)
      .eq("is_used", false);
    const total = count || 0;
    await supabase.from("products").update({ stock: total }).eq("id", productId);
    return total;
  }
  return Number(data || 0);
}

export async function confirmTopupAndCredit(
  topupId: number,
  userId: number
): Promise<{ credited: boolean; addedAmount: number; newBalance: number }> {
  const { data, error } = await supabase.rpc("confirm_topup_and_credit", {
    p_topup_id: topupId,
    p_user_id: userId,
  });
  if (!error) {
    const row = Array.isArray(data) ? data[0] : data;
    return {
      credited: Boolean(row?.credited),
      addedAmount: Number(row?.added_amount || 0),
      newBalance: Number(row?.new_balance || 0),
    };
  }

  console.error("RPC confirm_topup_and_credit fallback triggered:", error.message);

  const { data: updatedTopup } = await supabase
    .from("topups")
    .update({ status: "PAID", paid_at: new Date().toISOString() })
    .eq("id", topupId)
    .eq("user_id", userId)
    .eq("status", "PENDING")
    .select("amount")
    .maybeSingle();

  if (!updatedTopup) {
    const bal = await getUserBalance(userId);
    return { credited: false, addedAmount: 0, newBalance: bal };
  }

  const addedAmount = Number(updatedTopup.amount || 0);
  const currentBal = await getUserBalance(userId);
  const newBalance = currentBal + addedAmount;

  await supabase.from("users").upsert(
    {
      user_id: userId,
      balance: newBalance,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" }
  );

  return { credited: true, addedAmount, newBalance };
}

export async function adminAddUserBalance(
  userId: number,
  amount: number,
  source: "ADMIN_MANUAL" | "AUTO_REFUND" | "VOUCHER",
  note: string,
  invoice: string
): Promise<number> {
  const { data, error } = await supabase.rpc("admin_add_user_balance", {
    p_user_id: userId,
    p_amount: amount,
    p_source: source,
    p_note: note,
    p_invoice: invoice,
  });

  if (!error) {
    const row = Array.isArray(data) ? data[0] : data;
    return Number(row?.new_balance || 0);
  }

  console.error("RPC admin_add_user_balance fallback triggered:", error.message);

  const { data: existingUser } = await supabase
    .from("users")
    .select("balance")
    .eq("user_id", userId)
    .maybeSingle();

  const currentBalance = Number(existingUser?.balance || 0);
  const newBalance = currentBalance + amount;

  const { error: upsertErr } = await supabase.from("users").upsert(
    {
      user_id: userId,
      balance: newBalance,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" }
  );

  if (upsertErr) {
    throw new Error(`Gagal update saldo user: ${upsertErr.message}`);
  }

  const { error: topupErr } = await supabase.from("topups").insert({
    invoice,
    user_id: userId,
    amount,
    total_amount: amount,
    payment_id: null,
    source,
    note,
    status: "PAID",
    paid_at: new Date().toISOString(),
  });
  if (topupErr) {
    console.error("Insert audit topup fallback error:", topupErr.message);
  }

  return newBalance;
}

export async function deductUserBalance(
  userId: number,
  amount: number
): Promise<{ success: boolean; newBalance: number }> {
  const { data, error } = await supabase.rpc("deduct_user_balance", {
    p_user_id: userId,
    p_amount: amount,
  });
  if (!error) {
    const row = Array.isArray(data) ? data[0] : data;
    return {
      success: Boolean(row?.success),
      newBalance: Number(row?.new_balance || 0),
    };
  }

  console.error("RPC deduct_user_balance fallback triggered:", error.message);

  const currentBal = await getUserBalance(userId);
  if (amount <= 0 || currentBal < amount) {
    return { success: false, newBalance: currentBal };
  }

  const nextBal = currentBal - amount;
  const { data: updated } = await supabase
    .from("users")
    .update({ balance: nextBal, updated_at: new Date().toISOString() })
    .eq("user_id", userId)
    .eq("balance", currentBal)
    .select("balance")
    .maybeSingle();

  if (!updated) {
    const freshBal = await getUserBalance(userId);
    return { success: false, newBalance: freshBal };
  }
  return { success: true, newBalance: Number(updated.balance) };
}

export async function adminDeductUserBalance(
  userId: number,
  amount: number,
  note: string,
  invoice: string
): Promise<{ success: boolean; newBalance: number }> {
  const res = await deductUserBalance(userId, amount);
  if (!res.success) return res;

  await supabase.from("topups").insert({
    invoice,
    user_id: userId,
    amount,
    total_amount: amount,
    payment_id: null,
    source: "ADMIN_DEDUCT",
    note,
    status: "DEDUCTED",
    paid_at: new Date().toISOString(),
  });

  return res;
}

export async function claimTransactionPaid(trxId: number): Promise<boolean> {
  const { data, error } = await supabase.rpc("claim_transaction_paid", {
    p_trx_id: trxId,
  });
  if (!error) {
    return Boolean(data);
  }

  console.error("RPC claim_transaction_paid fallback triggered:", error.message);
  const { data: updated } = await supabase
    .from("transactions")
    .update({ status: "SELESAI", paid_at: new Date().toISOString() })
    .eq("id", trxId)
    .eq("status", "MENUNGGU_PEMBAYARAN")
    .select("id")
    .maybeSingle();

  return Boolean(updated);
}

export type VoucherType = "BALANCE" | "DISCOUNT_PERCENT";

export interface DiscountVoucherSummary {
  code: string;
  discountPercent: number;
  maxDiscount: number | null;
  minPurchase: number | null;
  expiresAt: string | null;
  isClaimed: boolean;
}

export interface DiscountCalculation {
  discountAmount: number;
  finalTotal: number;
}

export function calculatePercentDiscount(
  subtotal: number,
  discountPercent: number,
  maxDiscount: number | null
): DiscountCalculation {
  const cleanSubtotal = Math.max(0, Math.round(subtotal));
  const pct = Math.min(100, Math.max(0, Math.round(discountPercent)));
  if (cleanSubtotal <= 0 || pct <= 0) {
    return { discountAmount: 0, finalTotal: cleanSubtotal };
  }
  let discount = Math.round((cleanSubtotal * pct) / 100);
  if (maxDiscount != null && maxDiscount > 0) {
    discount = Math.min(discount, Math.round(maxDiscount));
  }
  discount = Math.min(cleanSubtotal, Math.max(0, discount));
  return {
    discountAmount: discount,
    finalTotal: Math.max(0, cleanSubtotal - discount),
  };
}

async function releaseStaleReservedClaimIfNeeded(claim: any): Promise<string> {
  const currentStatus = String(claim?.status || "USED");
  if (currentStatus !== "RESERVED") {
    return currentStatus;
  }

  let isStale = false;
  if (!claim?.transaction_id) {
    const claimedAtMs = claim?.claimed_at ? new Date(claim.claimed_at).getTime() : 0;
    isStale = claimedAtMs > 0 && Date.now() - claimedAtMs > 2 * 60 * 1000;
  } else {
    const { data: trx } = await supabase
      .from("transactions")
      .select("status, expired_at")
      .eq("id", claim.transaction_id)
      .maybeSingle();

    isStale =
      !trx ||
      trx.status === "BATAL" ||
      trx.status === "EXPIRED" ||
      trx.status === "DITOLAK" ||
      (trx.status === "MENUNGGU_PEMBAYARAN" &&
        trx.expired_at &&
        new Date(trx.expired_at).getTime() < Date.now());
  }

  if (isStale) {
    const { data: deleted } = await supabase
      .from("voucher_claims")
      .delete()
      .eq("id", claim.id)
      .eq("status", "RESERVED")
      .select("voucher_code");
    if (deleted && deleted.length > 0 && deleted[0].voucher_code) {
      const code = String(deleted[0].voucher_code);
      const { data: v } = await supabase
        .from("vouchers")
        .select("used_count")
        .eq("code", code)
        .maybeSingle();
      await supabase
        .from("vouchers")
        .update({ used_count: Math.max(0, Number(v?.used_count || 0) - 1) })
        .eq("code", code);
    }
    return "RELEASED";
  }

  return "RESERVED";
}

export async function claimVoucher(
  code: string,
  userId: number
): Promise<{
  ok: boolean;
  reason: string;
  voucherType: VoucherType;
  reward: number;
  maxDiscount: number | null;
  minPurchase: number | null;
  remainingQuota: number;
  expiresAt: string | null;
  newBalance: number;
}> {
  const cleanCode = code.trim().toUpperCase();
  const { data, error } = await supabase.rpc("claim_voucher_v2", {
    p_code: cleanCode,
    p_user_id: userId,
  });

  if (!error) {
    const row = Array.isArray(data) ? data[0] : data;
    const voucherType: VoucherType =
      row?.voucher_type === "DISCOUNT_PERCENT" ? "DISCOUNT_PERCENT" : "BALANCE";
    const maxDiscRaw = Number(row?.max_discount || 0);
    let expiresAt: string | null = null;
    let minPurchase: number | null = null;
    let remainingQuota = 0;
    if (row?.ok && voucherType === "DISCOUNT_PERCENT") {
      const { data: vMeta } = await supabase
        .from("vouchers")
        .select("expires_at, min_purchase, max_uses, used_count")
        .eq("code", cleanCode)
        .maybeSingle();
      expiresAt = vMeta?.expires_at ? String(vMeta.expires_at) : null;
      minPurchase =
        vMeta?.min_purchase != null && Number(vMeta.min_purchase) > 0
          ? Number(vMeta.min_purchase)
          : null;
      remainingQuota = Math.max(
        0,
        Number(vMeta?.max_uses || 0) - Number(vMeta?.used_count || 0)
      );
    }
    return {
      ok: Boolean(row?.ok),
      reason: String(row?.reason || ""),
      voucherType,
      reward: Number(row?.reward || 0),
      maxDiscount: maxDiscRaw > 0 ? maxDiscRaw : null,
      minPurchase,
      remainingQuota,
      expiresAt,
      newBalance: voucherType === "BALANCE" ? Number(row?.new_balance || 0) : 0,
    };
  }

  console.error("RPC claim_voucher_v2 fallback:", error.message);

  const { data: v, error: vErr } = await supabase
    .from("vouchers")
    .select("*")
    .eq("code", cleanCode)
    .maybeSingle();

  if (vErr) {
    throw new Error(`Tabel vouchers belum siap: ${vErr.message}`);
  }
  const voucherType: VoucherType =
    v?.voucher_type === "DISCOUNT_PERCENT" ? "DISCOUNT_PERCENT" : "BALANCE";
  const maxDiscount = v?.max_discount && Number(v.max_discount) > 0 ? Number(v.max_discount) : null;
  const minPurchase = v?.min_purchase && Number(v.min_purchase) > 0 ? Number(v.min_purchase) : null;
  const expiresAt = v?.expires_at ? String(v.expires_at) : null;

  if (!v || !v.is_active) {
    return {
      ok: false,
      reason: "Kode voucher tidak ditemukan atau sudah tidak aktif.",
      voucherType,
      reward: 0,
      maxDiscount: null,
      minPurchase: null,
      remainingQuota: 0,
      expiresAt: null,
      newBalance: 0,
    };
  }
  if (v.expires_at && new Date(v.expires_at).getTime() < Date.now()) {
    return {
      ok: false,
      reason: "Kode voucher sudah kadaluarsa.",
      voucherType,
      reward: 0,
      maxDiscount: null,
      minPurchase: null,
      remainingQuota: 0,
      expiresAt,
      newBalance: 0,
    };
  }
  if (Number(v.used_count) >= Number(v.max_uses)) {
    return {
      ok: false,
      reason: "Kuota voucher sudah habis.",
      voucherType,
      reward: 0,
      maxDiscount: null,
      minPurchase: null,
      remainingQuota: 0,
      expiresAt,
      newBalance: 0,
    };
  }

  // Voucher diskon persen: khusus checkout, TIDAK memakan kuota di /voucher
  if (voucherType === "DISCOUNT_PERCENT") {
    const { data: usedClaim } = await supabase
      .from("voucher_claims")
      .select("id")
      .eq("voucher_code", cleanCode)
      .eq("user_id", userId)
      .eq("status", "USED")
      .maybeSingle();

    if (usedClaim) {
      return {
        ok: false,
        reason: "Anda sudah pernah menggunakan kode diskon ini.",
        voucherType,
        reward: 0,
        maxDiscount,
        minPurchase,
        remainingQuota: 0,
        expiresAt,
        newBalance: 0,
      };
    }

    return {
      ok: true,
      reason: "CHECKOUT_ONLY",
      voucherType,
      reward: Number(v.reward_amount),
      maxDiscount,
      minPurchase,
      remainingQuota: Math.max(0, Number(v.max_uses) - Number(v.used_count)),
      expiresAt,
      newBalance: 0,
    };
  }

  // Fallback voucher BALANCE via RPC lama atau manual
  const legacyRes = await claimVoucherAndCredit(cleanCode, userId);
  return {
    ok: legacyRes.ok,
    reason: legacyRes.reason,
    voucherType: "BALANCE",
    reward: legacyRes.reward,
    maxDiscount: null,
    minPurchase: null,
    remainingQuota: 0,
    expiresAt,
    newBalance: legacyRes.newBalance,
  };
}

export async function claimVoucherAndCredit(
  code: string,
  userId: number
): Promise<{ ok: boolean; reason: string; reward: number; newBalance: number }> {
  const cleanCode = code.trim().toUpperCase();
  const { data, error } = await supabase.rpc("claim_voucher_and_credit", {
    p_code: cleanCode,
    p_user_id: userId,
  });

  if (!error) {
    const row = Array.isArray(data) ? data[0] : data;
    return {
      ok: Boolean(row?.ok),
      reason: String(row?.reason || ""),
      reward: Number(row?.reward || 0),
      newBalance: Number(row?.new_balance || 0),
    };
  }

  console.error("RPC claim_voucher_and_credit fallback:", error.message);

  const { data: v, error: vErr } = await supabase
    .from("vouchers")
    .select("*")
    .eq("code", cleanCode)
    .maybeSingle();

  if (vErr) {
    throw new Error(`Tabel vouchers belum siap: ${vErr.message}`);
  }
  if (!v || !v.is_active) {
    return { ok: false, reason: "Kode voucher tidak ditemukan atau sudah tidak aktif.", reward: 0, newBalance: 0 };
  }
  if (v.expires_at && new Date(v.expires_at).getTime() < Date.now()) {
    return { ok: false, reason: "Kode voucher sudah kadaluarsa.", reward: 0, newBalance: 0 };
  }
  if (Number(v.used_count) >= Number(v.max_uses)) {
    return { ok: false, reason: "Kuota voucher sudah habis.", reward: 0, newBalance: 0 };
  }

  const { error: claimErr } = await supabase.from("voucher_claims").insert({
    voucher_code: cleanCode,
    user_id: userId,
  });
  if (claimErr) {
    return { ok: false, reason: "Anda sudah pernah mengklaim kode voucher ini.", reward: 0, newBalance: 0 };
  }

  await supabase
    .from("vouchers")
    .update({ used_count: Number(v.used_count) + 1 })
    .eq("code", cleanCode);

  const reward = Number(v.reward_amount);
  const newBalance = await adminAddUserBalance(
    userId,
    reward,
    "VOUCHER",
    `Klaim voucher ${cleanCode}`,
    `VOUCHER-${cleanCode}-${userId}`
  );

  return { ok: true, reason: "OK", reward, newBalance };
}

export async function getUserActiveDiscountVouchers(
  userId: number
): Promise<DiscountVoucherSummary[]> {
  const { data: claims, error: claimsErr } = await supabase
    .from("voucher_claims")
    .select("id, voucher_code, status, transaction_id, claimed_at")
    .eq("user_id", userId)
    .in("status", ["CLAIMED", "RESERVED"])
    .order("claimed_at", { ascending: false });

  if (claimsErr || !claims || claims.length === 0) {
    return [];
  }

  const activeCodes: string[] = [];
  for (const c of claims) {
    const effectiveStatus = await releaseStaleReservedClaimIfNeeded(c);
    if (effectiveStatus === "CLAIMED") {
      activeCodes.push(String(c.voucher_code));
    }
  }

  if (activeCodes.length === 0) return [];

  const { data: vouchers, error: vErr } = await supabase
    .from("vouchers")
    .select("*")
    .in("code", activeCodes)
    .eq("is_active", true);

  if (vErr || !vouchers) return [];

  const nowMs = Date.now();
  const byCode = new Map<string, any>();
  for (const v of vouchers) {
    if (v.voucher_type !== "DISCOUNT_PERCENT") continue;
    if (v.expires_at && new Date(v.expires_at).getTime() < nowMs) continue;
    byCode.set(String(v.code), v);
  }

  const result: DiscountVoucherSummary[] = [];
  for (const code of activeCodes) {
    const v = byCode.get(code);
    if (!v) continue;
    const maxDisc = v.max_discount != null && Number(v.max_discount) > 0 ? Number(v.max_discount) : null;
    const minPurch = v.min_purchase != null && Number(v.min_purchase) > 0 ? Number(v.min_purchase) : null;
    result.push({
      code: String(v.code),
      discountPercent: Number(v.reward_amount),
      maxDiscount: maxDisc,
      minPurchase: minPurch,
      expiresAt: v.expires_at ? String(v.expires_at) : null,
      isClaimed: true,
    });
  }
  return result;
}

export async function previewDiscountVoucherForUser(
  code: string,
  userId: number,
  subtotal?: number
): Promise<{ ok: boolean; reason: string; voucher?: DiscountVoucherSummary }> {
  const cleanCode = code.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "");
  if (!cleanCode || cleanCode.length < 2) {
    return { ok: false, reason: "Kode voucher tidak valid." };
  }

  const { data: v, error: vErr } = await supabase
    .from("vouchers")
    .select("*")
    .eq("code", cleanCode)
    .maybeSingle();

  if (vErr) {
    return { ok: false, reason: `Gagal memeriksa voucher: ${vErr.message}` };
  }
  if (!v || !v.is_active) {
    return { ok: false, reason: "Kode voucher tidak ditemukan atau sudah tidak aktif." };
  }
  if (v.voucher_type !== "DISCOUNT_PERCENT") {
    return {
      ok: false,
      reason: `Kode "${cleanCode}" adalah voucher Bonus Saldo, bukan diskon belanja. Klaim lewat /voucher ${cleanCode} agar masuk ke saldo Anda.`,
    };
  }
  if (v.expires_at && new Date(v.expires_at).getTime() < Date.now()) {
    return { ok: false, reason: "Kode voucher diskon sudah kadaluarsa." };
  }

  const minPurch = v.min_purchase != null && Number(v.min_purchase) > 0 ? Number(v.min_purchase) : null;
  if (typeof subtotal === "number" && minPurch && subtotal < minPurch) {
    const kurang = minPurch - subtotal;
    return {
      ok: false,
      reason: `Minimal belanja ${formatRupiah(minPurch)} untuk memakai kode "${cleanCode}" (total belanja Anda ${formatRupiah(subtotal)}, kurang ${formatRupiah(kurang)}).`,
    };
  }

  const { data: claim } = await supabase
    .from("voucher_claims")
    .select("id, status, transaction_id, claimed_at")
    .eq("voucher_code", cleanCode)
    .eq("user_id", userId)
    .maybeSingle();

  let isClaimed = false;
  if (claim) {
    const status = await releaseStaleReservedClaimIfNeeded(claim);
    if (status === "USED") {
      return { ok: false, reason: "Anda sudah pernah menggunakan kode diskon ini." };
    }
    if (status === "RESERVED") {
      return {
        ok: false,
        reason: "Kode diskon ini sedang dipakai pada transaksi QRIS yang masih menunggu pembayaran.",
      };
    }
    isClaimed = status === "CLAIMED";
  }

  if (!isClaimed) {
    // Re-read fresh used_count setelah kemungkinan release stale claim
    const { data: freshV } = await supabase
      .from("vouchers")
      .select("used_count, max_uses")
      .eq("code", cleanCode)
      .maybeSingle();
    const usedCnt = Number(freshV?.used_count ?? v.used_count);
    const maxUses = Number(freshV?.max_uses ?? v.max_uses);
    if (usedCnt >= maxUses) {
      return { ok: false, reason: "Kuota kode voucher diskon sudah habis." };
    }
  }

  const maxDisc = v.max_discount != null && Number(v.max_discount) > 0 ? Number(v.max_discount) : null;
  return {
    ok: true,
    reason: "OK",
    voucher: {
      code: String(v.code),
      discountPercent: Number(v.reward_amount),
      maxDiscount: maxDisc,
      minPurchase: minPurch,
      expiresAt: v.expires_at ? String(v.expires_at) : null,
      isClaimed,
    },
  };
}

export async function useOrReserveDiscountVoucher(
  code: string,
  userId: number,
  mode: "USED" | "RESERVED",
  subtotal = 0
): Promise<{
  ok: boolean;
  reason: string;
  discountPercent: number;
  maxDiscount: number | null;
  minPurchase: number | null;
  wasPreclaimed: boolean;
}> {
  const cleanCode = code.trim().toUpperCase();
  const { data, error } = await supabase.rpc("use_or_reserve_discount_voucher", {
    p_code: cleanCode,
    p_user_id: userId,
    p_mode: mode,
    p_subtotal: Math.max(0, Math.round(subtotal)),
  });

  if (!error) {
    const row = Array.isArray(data) ? data[0] : data;
    const maxDisc = Number(row?.max_discount || 0);
    const minPurch = Number(row?.min_purchase || 0);
    return {
      ok: Boolean(row?.ok),
      reason: String(row?.reason || ""),
      discountPercent: Number(row?.discount_percent || 0),
      maxDiscount: maxDisc > 0 ? maxDisc : null,
      minPurchase: minPurch > 0 ? minPurch : null,
      wasPreclaimed: Boolean(row?.was_preclaimed),
    };
  }

  console.error("RPC use_or_reserve_discount_voucher fallback:", error.message);

  const preview = await previewDiscountVoucherForUser(cleanCode, userId, subtotal);
  if (!preview.ok || !preview.voucher) {
    return {
      ok: false,
      reason: preview.reason,
      discountPercent: 0,
      maxDiscount: null,
      minPurchase: null,
      wasPreclaimed: false,
    };
  }

  const nowIso = new Date().toISOString();
  if (preview.voucher.isClaimed) {
    await supabase
      .from("voucher_claims")
      .update({
        status: mode,
        used_at: mode === "USED" ? nowIso : null,
        transaction_id: null,
      })
      .eq("voucher_code", cleanCode)
      .eq("user_id", userId);
    return {
      ok: true,
      reason: "OK",
      discountPercent: preview.voucher.discountPercent,
      maxDiscount: preview.voucher.maxDiscount,
      minPurchase: preview.voucher.minPurchase,
      wasPreclaimed: true,
    };
  }

  const { error: insErr } = await supabase.from("voucher_claims").insert({
    voucher_code: cleanCode,
    user_id: userId,
    status: mode,
    used_at: mode === "USED" ? nowIso : null,
  });
  if (insErr) {
    return {
      ok: false,
      reason: "Kode voucher diskon sudah digunakan atau diklaim sebelumnya.",
      discountPercent: 0,
      maxDiscount: null,
      minPurchase: null,
      wasPreclaimed: false,
    };
  }

  const { data: freshV } = await supabase
    .from("vouchers")
    .select("used_count")
    .eq("code", cleanCode)
    .maybeSingle();
  await supabase
    .from("vouchers")
    .update({ used_count: Number(freshV?.used_count || 0) + 1 })
    .eq("code", cleanCode);

  return {
    ok: true,
    reason: "OK",
    discountPercent: preview.voucher.discountPercent,
    maxDiscount: preview.voucher.maxDiscount,
    minPurchase: preview.voucher.minPurchase,
    wasPreclaimed: false,
  };
}

export async function linkDiscountVoucherToTransaction(
  code: string,
  userId: number,
  trxId: number
): Promise<void> {
  const cleanCode = code.trim().toUpperCase();
  await supabase
    .from("voucher_claims")
    .update({ transaction_id: trxId })
    .eq("voucher_code", cleanCode)
    .eq("user_id", userId);
}

export async function releaseDiscountVoucher(
  code: string,
  userId: number,
  rollbackNewClaim = true
): Promise<void> {
  const cleanCode = code.trim().toUpperCase();
  const { error } = await supabase.rpc("release_discount_voucher", {
    p_code: cleanCode,
    p_user_id: userId,
    p_rollback_new_claim: rollbackNewClaim,
  });
  if (!error) return;

  console.error("RPC release_discount_voucher fallback:", error.message);
  const { data: deleted } = await supabase
    .from("voucher_claims")
    .delete()
    .eq("voucher_code", cleanCode)
    .eq("user_id", userId)
    .in("status", ["RESERVED", "USED"])
    .select("id");
  if (deleted && deleted.length > 0) {
    const { data: v } = await supabase
      .from("vouchers")
      .select("used_count")
      .eq("code", cleanCode)
      .maybeSingle();
    await supabase
      .from("vouchers")
      .update({ used_count: Math.max(0, Number(v?.used_count || 0) - 1) })
      .eq("code", cleanCode);
  }
}

export async function finalizeDiscountVoucherByTrx(trxId: number): Promise<void> {
  const { error } = await supabase.rpc("finalize_discount_voucher_by_trx", {
    p_trx_id: trxId,
  });
  if (!error) return;
  await supabase
    .from("voucher_claims")
    .update({ status: "USED", used_at: new Date().toISOString() })
    .eq("transaction_id", trxId)
    .eq("status", "RESERVED");
}

export async function releaseDiscountVoucherByTrx(trxId: number): Promise<void> {
  const { error } = await supabase.rpc("release_discount_voucher_by_trx", {
    p_trx_id: trxId,
  });
  if (!error) return;
  const { data: deleted } = await supabase
    .from("voucher_claims")
    .delete()
    .eq("transaction_id", trxId)
    .eq("status", "RESERVED")
    .select("voucher_code");
  if (deleted && deleted.length > 0 && deleted[0].voucher_code) {
    const code = String(deleted[0].voucher_code);
    const { data: v } = await supabase
      .from("vouchers")
      .select("used_count")
      .eq("code", code)
      .maybeSingle();
    await supabase
      .from("vouchers")
      .update({ used_count: Math.max(0, Number(v?.used_count || 0) - 1) })
      .eq("code", code);
  }
}
