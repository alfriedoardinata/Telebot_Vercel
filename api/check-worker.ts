import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createClient } from '@supabase/supabase-js';
import { getGetcontactTags } from '../src/getcontact-client.js';
import { processCheckTick, workerAuthorized } from '../src/check-worker.js';
import { sendCheckResult } from '../src/telegram-result.js';

const MAX_JOBS_PER_TICK = 5;
const TICK_TIME_BUDGET_MS = 20_000;

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!workerAuthorized(req.headers.authorization, process.env.CHECK_WORKER_SECRET)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const mode = process.env.CHECK_AUTOMATION_MODE;
  if (mode !== 'admin' && mode !== 'all') return res.status(503).json({ error: 'Automation disabled' });
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY, token = process.env.BOT_TOKEN;
  const admin = Number(process.env.ADMIN_TELEGRAM_ID);
  if (!url || !key || !token || !Number.isSafeInteger(admin) || admin <= 0) {
    return res.status(503).json({ error: 'Worker configuration incomplete' });
  }
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const startedAt = Date.now();
  const results: string[] = [];
  let lastStatus = 'idle';

  try {
    for (let i = 0; i < MAX_JOBS_PER_TICK; i += 1) {
      if (i > 0 && Date.now() - startedAt >= TICK_TIME_BUDGET_MS) break;
      const outcome = await processCheckTick({
        db,
        getTags: getGetcontactTags,
        adminOnlyId: mode === 'admin' ? admin : undefined,
        sendResult: (chatId, text, document, replyMarkup) => sendCheckResult(token, chatId, text, document, replyMarkup),
        notifyAdmin: Number.isSafeInteger(admin) && admin > 0
          ? (text) => sendCheckResult(token, admin, text)
          : undefined,
        autoCancelOnFailure: true
      });
      lastStatus = outcome.status;
      if (outcome.status === 'idle') break;
      results.push(outcome.status);
      if (outcome.status === 'quota_limit_manual' || outcome.status === 'quota_limit_cancelled') {
        break;
      }
    }
    return res.status(200).json({ status: lastStatus, processed: results.length, results });
  } catch {
    console.error('Check worker tick failed; no private payload logged');
    return res.status(500).json({ error: 'Worker operation failed' });
  }
}
