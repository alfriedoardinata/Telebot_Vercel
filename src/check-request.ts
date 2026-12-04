import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

// UUID v5 in the DNS namespace. Same bot/update pair must use the same primary key
// across retries, deployments and instances; intentional new messages stay distinct.
export function checkRequestId(botId: number, updateId: number): string {
  if (!Number.isSafeInteger(botId) || botId < 1 || !Number.isSafeInteger(updateId) || updateId < 0) {
    throw new Error('Invalid Telegram identity');
  }
  const bytes = createHash('sha1')
    .update(Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex'))
    .update(`getcontact/manual-check/${botId}/${updateId}`, 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function enqueueManualCheck(
  db: Pick<SupabaseClient, 'from'>,
  input: { botId: number; updateId: number; telegramId: number; phone: string }
): Promise<{ id: string; created: boolean; status: string }> {
  const id = checkRequestId(input.botId, input.updateId);
  const { data, error } = await db.from('gtc_manual_checks').insert({
    id, telegram_id: input.telegramId, phone_e164: input.phone
  }).select('id,status').single();
  if (!error && data) return { id: data.id, status: data.status, created: true };
  if (error?.code !== '23505') throw new Error('Cannot create check request');

  // The database PK is the concurrency guard. Do not upsert: a replay must never
  // reset completed/cancelled requests or overwrite their result and billing data.
  const existing = await db.from('gtc_manual_checks').select('id,status')
    .eq('id', id).eq('telegram_id', input.telegramId).eq('phone_e164', input.phone).single();
  if (existing.error || !existing.data) throw new Error('Cannot verify duplicate check request');
  return { id: existing.data.id, status: existing.data.status, created: false };
}
