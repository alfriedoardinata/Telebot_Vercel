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
  await supabase.from("user_states").upsert(
    {
      user_id: userId,
      state,
      payload,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" }
  );
}

export async function getUserState(userId: number): Promise<UserState | null> {
  const { data } = await supabase
    .from("user_states")
    .select("user_id, state, payload")
    .eq("user_id", userId)
    .maybeSingle();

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
  if (error) throw new Error(`RPC confirm_topup_and_credit gagal: ${error.message}`);
  const row = Array.isArray(data) ? data[0] : data;
  return {
    credited: Boolean(row?.credited),
    addedAmount: Number(row?.added_amount || 0),
    newBalance: Number(row?.new_balance || 0),
  };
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
  if (error) throw new Error(`RPC admin_add_user_balance gagal: ${error.message}`);
  const row = Array.isArray(data) ? data[0] : data;
  return Number(row?.new_balance || 0);
}

export async function deductUserBalance(
  userId: number,
  amount: number
): Promise<{ success: boolean; newBalance: number }> {
  const { data, error } = await supabase.rpc("deduct_user_balance", {
    p_user_id: userId,
    p_amount: amount,
  });
  if (error) throw new Error(`RPC deduct_user_balance gagal: ${error.message}`);
  const row = Array.isArray(data) ? data[0] : data;
  return {
    success: Boolean(row?.success),
    newBalance: Number(row?.new_balance || 0),
  };
}

export async function claimTransactionPaid(trxId: number): Promise<boolean> {
  const { data, error } = await supabase.rpc("claim_transaction_paid", {
    p_trx_id: trxId,
  });
  if (error) throw new Error(`RPC claim_transaction_paid gagal: ${error.message}`);
  return Boolean(data);
}
