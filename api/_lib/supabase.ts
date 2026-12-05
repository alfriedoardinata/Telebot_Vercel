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

  return (data || []).map((p: any) => ({
    id: Number(p.id),
    name: String(p.name),
    price: Number(p.price),
    stock: Number(p.stock || 0),
    description: p.description ?? null,
    is_active: p.is_active !== false,
    delivery_type: p.delivery_type === "MANUAL" || Number(p.id) === 1 ? "MANUAL" : "AUTO_TXT",
  }));
}

export async function getProductById(productId: number): Promise<Product | null> {
  const { data } = await supabase
    .from("products")
    .select("*")
    .eq("id", productId)
    .maybeSingle();

  if (!data) return null;
  return {
    id: Number(data.id),
    name: String(data.name),
    price: Number(data.price),
    stock: Number(data.stock || 0),
    description: data.description ?? null,
    is_active: data.is_active !== false,
    delivery_type: data.delivery_type === "MANUAL" || Number(data.id) === 1 ? "MANUAL" : "AUTO_TXT",
  };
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

export async function getRestockNotifyEnabled(): Promise<boolean> {
  const { data } = await supabase
    .from("user_states")
    .select("payload")
    .eq("user_id", BOT_SETTINGS_USER_ID)
    .maybeSingle();

  const payload = (data?.payload as Record<string, any>) || {};
  // Default ON agar langsung aktif setelah dipasang, bisa di-OFF kapan saja di Panel Admin
  return payload.notify_restock !== false;
}

export async function setRestockNotifyEnabled(enabled: boolean): Promise<void> {
  const { data } = await supabase
    .from("user_states")
    .select("payload")
    .eq("user_id", BOT_SETTINGS_USER_ID)
    .maybeSingle();

  const currentPayload = (data?.payload as Record<string, any>) || {};
  await supabase.from("user_states").upsert(
    {
      user_id: BOT_SETTINGS_USER_ID,
      state: "BOT_SETTINGS",
      payload: { ...currentPayload, notify_restock: enabled },
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" }
  );
}

export async function syncProductStock(productId: number): Promise<number> {
  const { data, error } = await supabase.rpc("sync_product_stock", {
    p_product_id: productId,
  });
  if (error) {
    // Fallback manual count if RPC unavailable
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

  // Fallback atomic conditional update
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
  source: "ADMIN_MANUAL" | "AUTO_REFUND",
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

  // Fallback langsung jika RPC belum dibuat / gagal schema cache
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

  // Catat log ke topups (jangan gagalkan penambahan saldo jika log error)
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
