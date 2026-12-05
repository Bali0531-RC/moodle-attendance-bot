import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

// Prefer IPv4 over IPv6 so fbcdn.net requests never stall for 4s+ on servers/Docker without IPv6 routing
dns.setDefaultResultOrder('ipv4first');

import { DATA_DIR, HEARTBEAT_FILE, USER_DATA_DIR, CONFIG_PATH } from './paths.js';
import { getConfig, initConfig, watchConfig } from './config.js';
import { log } from './logger.js';
import { notify } from './notify.js';
import { CodeManager } from './codes.js';
import { ensureMoodleLoggedIn, attemptCodeAcrossLinks, withMainPageLock } from './moodle.js';
import { checkActiveSchedule } from './schedule.js';
import { attachVirtualPasskeyAuthenticator } from './passkey.js';
import { restorePortableAuthStateIfPresent, savePortableAuthState } from './auth-state.js';
import { attachMessengerObserver, checkAndRecoverMessengerSession, createChatHandlers } from './messenger.js';
import { startInteractiveCli } from './cli.js';

const SESSION_ALERT_COOLDOWN_MS = 30 * 60_000;

async function main() {
  initConfig();
  watchConfig(CONFIG_PATH);
  fs.mkdirSync(DATA_DIR, { recursive: true });

  const isHeadless = process.env.HEADLESS === 'true' || Boolean(getConfig().headless);
  log.info(`🚀 Böngésző indítása (${isHeadless ? 'HEADLESS SZERVER MÓD' : 'ABLAKOS MÓD'}) elmentett profillal...`);

  for (const lockFile of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    const p = path.join(USER_DATA_DIR, lockFile);
    try {
      if (fs.existsSync(p) || fs.lstatSync(p)) fs.unlinkSync(p);
    } catch {}
  }

  const context = await chromium.launchPersistentContext(USER_DATA_DIR, {
    headless: isHeadless,
    viewport: { width: 1280, height: 800 },
    args: ['--disable-blink-features=AutomationControlled', '--password-store=basic', '--no-sandbox', '--disable-dev-shm-usage'],
  });

  await restorePortableAuthStateIfPresent(context);

  const pages = context.pages();
  const messengerPage = pages[0] || (await context.newPage());
  const moodlePage = pages[1] || (await context.newPage());

  // Attach Chromium CDP Virtual FIDO2 Passkey Authenticator to ALL tabs (existing and newly opened!)
  const passkeyManager = await attachVirtualPasskeyAuthenticator(context);

  // ---- Parallel code jobs: every code gets its own tab, so codes never wait for each other ----------
  const codes = new CodeManager({
    getConfig,
    openPage: () => context.newPage(),
    attempt: attemptCodeAcrossLinks,
    isActive: (cfg) => checkActiveSchedule(cfg),
    notify,
  });

  const handlers = createChatHandlers({ context, messengerPage, moodlePage, getConfig, codes, notify });
  await attachMessengerObserver(messengerPage, handlers);

  log.info(`🌐 Messenger megnyitása: ${getConfig().messenger_group_url}`);
  await messengerPage.goto(getConfig().messenger_group_url, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await messengerPage.waitForTimeout(2500);

  // ---- Session health with alerts (only on state changes, so no spam) -----------------------------
  const health = { messenger: true, moodle: true, silenceAlertedAt: 0 };

  async function checkMessenger(verbose) {
    const ok = await checkAndRecoverMessengerSession(context, messengerPage, { getConfig, verbose });
    if (!ok && health.messenger) {
      notify('A Messenger kijelentkezett! Lépj be újra (vagy add meg az FB_EMAIL / FB_PASS értékeket).', {
        level: 'error',
        dedupeKey: 'messenger-down',
        cooldownMs: SESSION_ALERT_COOLDOWN_MS,
      });
    } else if (ok && !health.messenger) {
      notify('A Messenger session helyreállt.', { level: 'success' });
    }
    health.messenger = ok;
    return ok;
  }

  async function checkMoodle(url) {
    const ok = await ensureMoodleLoggedIn(moodlePage, url);
    if (!ok && health.moodle) {
      notify('A Moodle / KCA belépés nem sikerült, a bot nem tud jelenlétet rögzíteni!', {
        level: 'error',
        dedupeKey: 'moodle-down',
        cooldownMs: SESSION_ALERT_COOLDOWN_MS,
      });
    } else if (ok && !health.moodle) {
      notify('A Moodle session helyreállt.', { level: 'success' });
    }
    health.moodle = ok;
    return ok;
  }

  await checkMessenger(true);

  const moodleKeepAliveUrl = new URL('/my/', getConfig().moodle_base_url).href;
  log.info(`🎓 Moodle megnyitása: ${moodleKeepAliveUrl}`);
  await withMainPageLock(async () => {
    await moodlePage.goto(moodleKeepAliveUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await checkMoodle(moodleKeepAliveUrl);
  });

  const timers = [];
  timers.push(setTimeout(() => savePortableAuthState(context), 15000));

  // Messenger health check every 2 minutes + "is the observer still seeing anything?" watchdog
  timers.push(
    setInterval(async () => {
      try {
        await checkMessenger(false);
        const silenceMin = getConfig().observer_silence_minutes;
        if (silenceMin > 0 && checkActiveSchedule(getConfig()).active) {
          const quietMs = Date.now() - handlers.activity.lastAt;
          if (quietMs > silenceMin * 60_000 && Date.now() - health.silenceAlertedAt > 3 * 3600_000) {
            health.silenceAlertedAt = Date.now();
            log.warn(`⚠️ [FIGYELŐ] ${Math.round(quietMs / 60000)} perce nem érkezett üzenet a csoportból – lehet, hogy a Messenger felülete megváltozott.`);
            notify(`${Math.round(quietMs / 60000)} perce nem látok új üzenetet a csoportban (óra közben). Ha ez nem normális, a Messenger DOM megváltozhatott.`, {
              level: 'warn',
            });
          }
        }
      } catch (err) {
        log.warn(`[HEALTH] ${err.message}`);
      }
    }, 2 * 60_000)
  );

  // Moodle keep-alive: self-rescheduling so config.json changes to keep_alive_minutes apply live.
  // Runs under the main-page lock, so it can never navigate away in the middle of a QR submission.
  let keepAliveTimer = null;
  const scheduleKeepAlive = () => {
    keepAliveTimer = setTimeout(async () => {
      try {
        log.info('🔄 [KEEP-ALIVE] Moodle (/my/), KCA & Messenger session frissítése...');
        await checkMessenger(true);
        await withMainPageLock(async () => {
          await moodlePage.goto(moodleKeepAliveUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
          await checkMoodle(moodleKeepAliveUrl);
        });
        await savePortableAuthState(context);
      } catch (err) {
        log.warn(`[KEEP-ALIVE HIBA] ${err.message}`);
      } finally {
        scheduleKeepAlive();
      }
    }, (getConfig().keep_alive_minutes || 10) * 60_000);
  };
  scheduleKeepAlive();

  // Heartbeat file – the Docker HEALTHCHECK reads it
  const beat = () => fs.writeFile(HEARTBEAT_FILE, String(Date.now()), () => {});
  beat();
  timers.push(setInterval(beat, 30_000));

  // ---- Graceful shutdown -------------------------------------------------------------------------
  let shuttingDown = false;
  async function shutdown(reason) {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`Belépési állapot + Passkey mentése és leállítás (${reason})...`);
    timers.forEach(clearTimeout);
    clearTimeout(keepAliveTimer);
    try {
      await codes.cancelAll();
      if (passkeyManager?.sync) await passkeyManager.sync();
      await savePortableAuthState(context);
      await context.close();
    } catch (err) {
      log.warn(`[LEÁLLÍTÁS] ${err.message}`);
    }
    process.exit(0);
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  startInteractiveCli({ context, messengerPage, moodlePage, passkeyManager, handlers, codes, getConfig, shutdown });
  notify('A bot elindult és figyel.', { level: 'info' });
}

process.on('unhandledRejection', (err) => log.error('[UNHANDLED REJECTION]', err));

main().catch((err) => {
  log.error('Végzetes hiba:', err);
  notify(`A bot végzetes hibával leállt: ${err.message}`, { level: 'error' });
  setTimeout(() => process.exit(1), 1500);
});
