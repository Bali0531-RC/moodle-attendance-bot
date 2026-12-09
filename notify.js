import { log } from './logger.js';

/**
 * Fire-and-forget push notifications so a headless server never fails silently.
 * Configure any of (all optional, can be combined):
 *   TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID
 *   DISCORD_WEBHOOK_URL
 *   NTFY_URL (e.g. https://ntfy.sh/my-secret-topic) [+ NTFY_TOKEN]
 */
const lastSent = new Map();

export function notificationChannels(env = process.env) {
  const channels = [];
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) channels.push('telegram');
  if (env.DISCORD_WEBHOOK_URL) channels.push('discord');
  if (env.NTFY_URL) channels.push('ntfy');
  return channels;
}

async function post(url, init) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

/**
 * @param {string} message
 * @param {{ level?: 'info'|'success'|'warn'|'error', dedupeKey?: string, cooldownMs?: number }} [opts]
 */
export async function notify(message, { level = 'info', dedupeKey, cooldownMs = 0 } = {}) {
  const env = process.env;
  const channels = notificationChannels(env);
  if (channels.length === 0) return false;

  if (dedupeKey && cooldownMs > 0) {
    const last = lastSent.get(dedupeKey) || 0;
    if (Date.now() - last < cooldownMs) return false;
    lastSent.set(dedupeKey, Date.now());
  }

  const icon = { info: 'ℹ️', success: '✅', warn: '⚠️', error: '🚨' }[level] || 'ℹ️';
  const text = `${icon} Moodle bot: ${message}`;
  const jobs = [];

  if (channels.includes('telegram')) {
    jobs.push(
      post(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text }),
      }).catch((e) => `telegram: ${e.message}`)
    );
  }
  if (channels.includes('discord')) {
    jobs.push(
      post(env.DISCORD_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: text.slice(0, 1900) }),
      }).catch((e) => `discord: ${e.message}`)
    );
  }
  if (channels.includes('ntfy')) {
    const headers = { Title: 'Moodle attendance bot', Priority: level === 'error' ? '5' : level === 'warn' ? '4' : '3' };
    if (env.NTFY_TOKEN) headers.Authorization = `Bearer ${env.NTFY_TOKEN}`;
    jobs.push(post(env.NTFY_URL, { method: 'POST', headers, body: text }).catch((e) => `ntfy: ${e.message}`));
  }

  const results = await Promise.all(jobs);
  for (const r of results) if (typeof r === 'string') log.warn(`⚠️ [ÉRTESÍTÉS HIBA] ${r}`);
  return true;
}
