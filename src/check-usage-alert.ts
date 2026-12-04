import type { SupabaseClient } from '@supabase/supabase-js';

type UsageDb = Pick<SupabaseClient, 'rpc'>;

function safeRpcErrorContext(error: unknown): string {
  if (!error || typeof error !== 'object') return 'code=unknown, status=unknown';
  const value = error as { code?: unknown; status?: unknown };
  const code = typeof value.code === 'string' && /^[A-Z0-9_]{1,24}$/.test(value.code) ? value.code : 'unknown';
  const status = typeof value.status === 'number' && Number.isInteger(value.status) ? String(value.status) : 'unknown';
  return `code=${code}, status=${status}`;
}

export type CheckLimitStatus = {
  cycleId: number;
  usedCount: number;
  limitCount: number;
  remaining: number;
  alertState?: string;
  maintenanceAutoDisabled?: boolean;
  maintenanceEnabled: boolean;
  maintenanceSource: string;
};

export function parseCheckLimitStatus(raw: unknown): CheckLimitStatus {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    cycleId: Number(value.cycle_id ?? 1),
    usedCount: Number(value.used_count ?? 0),
    limitCount: Number(value.limit_count ?? 35),
    remaining: Number(value.remaining ?? 0),
    alertState: typeof value.alert_state === 'string' ? value.alert_state : undefined,
    maintenanceAutoDisabled: value.maintenance_auto_disabled === true,
    maintenanceEnabled: value.maintenance_enabled === true,
    maintenanceSource: typeof value.maintenance_source === 'string' ? value.maintenance_source : ''
  };
}

/** Record a completed check in the current dynamic cycle once per request_id.
 * When used_count reaches limit_count, the SQL RPC automatically enables
 * maintenance mode and queues an admin alert, then we attempt delivery here. */
export async function recordCompletedCheckAndNotify(
  db: UsageDb,
  requestId: string,
  notifyAdmin: (text: string) => Promise<void>
): Promise<void> {
  const { error } = await db.rpc('gtc_register_check_limit_usage', { p_request_id: requestId });
  if (error) {
    console.error(`Supabase RPC gtc_register_check_limit_usage failed (${safeRpcErrorContext(error)})`);
    throw new Error('Could not record completed check limit usage');
  }
  await sendPendingCheckUsageAlert(db, notifyAdmin);
}

/** Drain at most one pending check-limit alert with a database lease to prevent duplicates. */
export async function sendPendingCheckUsageAlert(
  db: UsageDb,
  notifyAdmin: (text: string) => Promise<void>
): Promise<void> {
  const { data, error } = await db.rpc('gtc_claim_check_limit_alert');
  if (error) {
    console.error(`Supabase RPC gtc_claim_check_limit_alert failed (${safeRpcErrorContext(error)})`);
    throw new Error('Could not claim check limit alert');
  }
  if (!data || typeof data !== 'object') return;

  const alert = data as Record<string, unknown>;
  const cycleId = Number(alert.cycle_id);
  const usedCount = Number(alert.used_count);
  const limitCount = Number(alert.limit_count);
  const lease = typeof alert.lease === 'string' ? alert.lease : '';
  if (
    !Number.isSafeInteger(cycleId) ||
    !Number.isSafeInteger(usedCount) ||
    !Number.isSafeInteger(limitCount) ||
    limitCount < 1 ||
    !lease
  ) {
    throw new Error('Check limit alert payload is invalid');
  }

  let sent = false;
  try {
    await notifyAdmin(
      `🚨 BATAS MAKSIMAL CEK TERCAPAI\n\n` +
        `Siklus: #${cycleId}\n` +
        `Terpakai: ${usedCount} / ${limitCount} cek\n` +
        `Mode maintenance: AKTIF OTOMATIS\n\n` +
        `Permintaan cek baru sementara ditutup untuk pengguna.\n` +
        `Untuk membuka kembali otomatis:\n` +
        `• Naikkan batas: /batas_cek ${limitCount + 3}\n` +
        `• Reset siklus ke 0: /batas_cek_reset\n` +
        `• Lihat status: /batas_cek`
    );
    sent = true;
  } finally {
    const { error: ackError } = await db.rpc('gtc_ack_check_limit_alert', {
      p_lease: lease,
      p_sent: sent
    });
    if (ackError) {
      console.error(`Supabase RPC gtc_ack_check_limit_alert failed (${safeRpcErrorContext(ackError)})`);
      throw new Error('Could not acknowledge check limit alert');
    }
  }
}
