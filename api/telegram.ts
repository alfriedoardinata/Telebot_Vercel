import type { VercelRequest, VercelResponse } from '@vercel/node';
import { webhookCallback } from 'grammy';
import { bot } from '../src/bot.js';
const handle = webhookCallback(bot,'http');
export default async function handler(req:VercelRequest,res:VercelResponse) {
 if(req.method!=='POST') return res.status(405).json({error:'Method not allowed'});
 const secret=process.env.TELEGRAM_WEBHOOK_SECRET;
 if(!secret || req.headers['x-telegram-bot-api-secret-token']!==secret) return res.status(401).json({error:'Unauthorized'});
 try { await handle(req,res); } catch(e) { console.error('Webhook error',e); if(!res.headersSent) res.status(500).json({error:'Internal error'}); }
}
