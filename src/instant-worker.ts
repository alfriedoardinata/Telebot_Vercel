import { setTimeout as delay } from 'node:timers/promises';
import { createClient } from '@supabase/supabase-js';
import { getGetcontactTags } from './getcontact-client.js';
import { processCheckTick } from './check-worker.js';
import { sendCheckResult } from './telegram-result.js';

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const token = process.env.BOT_TOKEN;
const mode = process.env.CHECK_AUTOMATION_MODE;
const adminRaw = process.env.ADMIN_TELEGRAM_ID ?? '';
const adminId = /^\d+$/.test(adminRaw) ? Number(adminRaw) : null;

if (!supabaseUrl || !supabaseKey || !token || (mode !== 'admin' && mode !== 'all') ||
    adminId === null || !Number.isSafeInteger(adminId) || adminId <= 0) {
  console.error('Instant worker configuration incomplete. Check private Pterodactyl environment variables.');
  process.exit(1);
}

const db = createClient(supabaseUrl, supabaseKey, {
  auth: { persistSession: false, autoRefreshToken: false }
});
let stopped = false;
process.on('SIGINT', () => { stopped = true; });
process.on('SIGTERM', () => { stopped = true; });

console.log('Pterodactyl instant-check worker started.');
while (!stopped) {
  try {
    const outcome = await processCheckTick({
      db,
      getTags: getGetcontactTags,
      queueMode: 'instant',
      adminOnlyId: mode === 'admin' ? adminId : undefined,
      sendResult: (chatId, text, document, replyMarkup) => sendCheckResult(token, chatId, text, document, replyMarkup),
      notifyAdmin: (text) => sendCheckResult(token, adminId, text),
      autoCancelOnFailure: true
    });
    await delay(outcome.status === 'idle' ? 1000 : 300);
  } catch {
    console.error('Instant worker tick failed; retrying without logging private data.');
    await delay(5000);
  }
}
console.log('Pterodactyl instant-check worker stopped.');
