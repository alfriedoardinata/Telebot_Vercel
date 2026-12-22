import { createClient } from "@supabase/supabase-js";
import { SUPABASE_KEY, SUPABASE_URL } from "./config.js";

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

  // Fallback jika RPC belum ter-cache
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
