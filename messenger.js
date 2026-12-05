import { decodeQrFromBuffer } from './qr.js';
import { extractSixCharCode } from './extractor.js';
import { submitQrUrl } from './moodle.js';
import { checkActiveSchedule } from './schedule.js';
import { loadSavedPasskeys } from './passkey.js';
import { hasValidMessengerSession } from './auth-state.js';
import { log } from './logger.js';
import { TtlSet } from './util.js';

/**
 * Filters out Messenger profile pictures, avatars, reaction icons, emojis, and small UI thumbnails.
 */
function isIgnorableMessengerImage(imgSrc) {
  if (!imgSrc) return true;
  if (
    imgSrc.includes('emoji') ||
    imgSrc.includes('static.xx.fbcdn.net') ||
    imgSrc.includes('/rsrc.php') ||
    imgSrc.includes('/t39.30808-1/') ||
    imgSrc.includes('/t1.30497-1/')
  ) {
    return true;
  }
  // Ignore small square avatar thumbnails (e.g. stp=dst-jpg_s100x100_tt6, p50x50, p36x36, s60x60)
  if (/[/_?&][sp](?:16x16|20x20|24x24|28x28|32x32|36x36|40x40|48x48|50x50|60x60|64x64|75x75|80x80|96x96|100x100)(?:[_&./]|$)/i.test(imgSrc)) {
    return true;
  }
  return false;
}

/** Messenger thread id of a URL (".../t/123", ".../e2ee/t/123"), or null. */
export function threadIdOf(url) {
  return String(url || '').match(/\/t\/([^/?#]+)/)?.[1] || null;
}

/**
 * Detects if Messenger tab is logged out, asking for "Continue as...", or asking for the 6-digit E2EE PIN.
 * Automatically recovers if possible or logs a clear alert!
 */
export async function checkAndRecoverMessengerSession(context, messengerPage, { getConfig, verbose = true }) {
  const config = getConfig();
  try {
    const url = messengerPage.url();
    const cookiesValid = await hasValidMessengerSession(context);

    // 1. Check if there is a "Continue as [Name]" / "Folytatás mint..." one-click button
    const continueBtn = messengerPage
      .locator(
        'button:has-text("Continue as"), button:has-text("Folytatás"), div[role="button"]:has-text("Continue as"), div[role="button"]:has-text("Folytatás")'
      )
      .first();
    if ((await continueBtn.count()) > 0 && (await continueBtn.isVisible())) {
      log.info('🔐 [MESSENGER AUTO-LOGIN] "Folytatás mint..." gomb észlelve, kattintás...');
      await continueBtn.click();
      await messengerPage.waitForTimeout(3000);
    }

    // 2. Check if Messenger is asking for email + password login form
    const loginInput = messengerPage.locator('input[name="email"], input#email').first();
    const passInput = messengerPage.locator('input[name="pass"], input#pass').first();
    const isLoginScreen =
      !cookiesValid ||
      url.includes('/login') ||
      ((await loginInput.count()) > 0 && (await loginInput.isVisible()));

    if (isLoginScreen) {
      const fbEmail = process.env.FB_EMAIL?.trim();
      const fbPass = process.env.FB_PASS?.trim();

      if (fbEmail && fbPass && (await loginInput.count()) > 0) {
        log.info('🔐 [MESSENGER AUTO-LOGIN] Kijelentkezés észlelve! Automatikus belépés FB_EMAIL / FB_PASS-szal...');
        await loginInput.fill(fbEmail);
        await passInput.fill(fbPass);
        const keepSignedIn = messengerPage.locator('input[name="persistent"], input[type="checkbox"]').first();
        if ((await keepSignedIn.count()) > 0) {
          await keepSignedIn.check().catch(() => {});
        }
        const submitBtn = messengerPage.locator('button[name="login"], button#loginbutton, button[type="submit"]').first();
        await Promise.all([
          messengerPage.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {}),
          submitBtn.click(),
        ]);
        await messengerPage.waitForTimeout(4000);
      } else {
        log.error(
          `🚨 [MESSENGER KIJELENTKEZVE!] A Messenger nincs belépve (hiányzik a c_user/xs süti, URL: ${url})! Lépj be újra és futtasd a "save" parancsot (vagy add meg az FB_EMAIL / FB_PASS értékeket a .env-ben)!`
        );
        return false;
      }
    }

    // 3. Check if Facebook/Messenger is asking for a Passkey 2FA button ("Continue with passkey" / "Use passkey" / "Sign in with passkey")
    // Since we have the CDP Virtual Passkey Authenticator attached, clicking this button will immediately sign the challenge in 0ms!
    const savedPasskeys = loadSavedPasskeys();
    if (savedPasskeys.length > 0) {
      const passkeyLoginBtn = messengerPage
        .locator(
          'div[role="button"]:has-text("passkey"), button:has-text("passkey"), div[role="button"]:has-text("jelkulcs"), button:has-text("jelkulcs"), div[role="button"]:has-text("Passkey"), button:has-text("Passkey")'
        )
        .first();
      if ((await passkeyLoginBtn.count()) > 0 && (await passkeyLoginBtn.isVisible())) {
        log.info('⚡ [VIRTUAL PASSKEY 2FA] Passkey belépés gomb észlelve -> kattintás és automatikus kriptográfiai aláírás...');
        await passkeyLoginBtn.click().catch(() => {});
        await messengerPage.waitForTimeout(3000);
      }
    }

    // 4. Check if Messenger E2EE 6-digit PIN input is visible
    const pinInput = messengerPage
      .locator(
        'input[autocomplete="one-time-code"], input#mw-numeric-code-input-prevent-composer-focus-steal, input[aria-label*="PIN" i], input[aria-label*="kód" i], input[type="password"][maxlength="6"]'
      )
      .first();
    if ((await pinInput.count()) > 0 && (await pinInput.isVisible())) {
      const e2eePin = process.env.MESSENGER_PIN?.trim() || config.messenger_pin;
      if (e2eePin) {
        log.info('🔐 [MESSENGER E2EE PIN] Titkosított chat PIN ablak észlelve, automatikus kitöltés...');
        await pinInput.fill(String(e2eePin));
        await messengerPage.waitForTimeout(2500);
      } else {
        log.warn(
          '⚠️ [MESSENGER E2EE PIN] A Messenger kéri a 6-jegyű titkosítási PIN kódot! Add meg a .env-ben (MESSENGER_PIN=123456) vagy a config.json-ban ("messenger_pin": "123456")!'
        );
      }
    }

    // 4. Verify we are actually on the target group thread
    const wantedThread = threadIdOf(config.messenger_group_url);
    if (cookiesValid && config.messenger_group_url && wantedThread && threadIdOf(messengerPage.url()) !== wantedThread) {
      log.info(`🧭 [MESSENGER] Nem a beállított csoport van megnyitva (${threadIdOf(messengerPage.url()) || 'nincs szál'} ≠ ${wantedThread}), visszanavigálás...`);
      await messengerPage.goto(config.messenger_group_url, { waitUntil: 'domcontentloaded' }).catch(() => {});
      if (threadIdOf(messengerPage.url()) !== wantedThread) {
        log.warn(`⚠️ [MESSENGER] A beállított csoport (${wantedThread}) nem töltődött be: ${messengerPage.url()}`);
      }
    }

    const finalValid = await hasValidMessengerSession(context);
    if (finalValid && verbose) {
      log.info('✅ [MESSENGER STATUS] Session aktív (c_user & xs sütik érvényesek)!');
    }
    return finalValid;
  } catch (err) {
    log.warn(`⚠️ [MESSENGER CHECK HIBA] ${err.message}`);
    return false;
  }
}

/**
 * Everything that reacts to new chat content. Created once per run and shared with the CLI.
 */
export function createChatHandlers({ context, messengerPage, moodlePage, getConfig, codes, notify = () => {} }) {
  // Short-lived dedupe (Messenger re-renders nodes); expiring so a code that is re-sent later is NOT dropped.
  const seenTexts = new TtlSet(90_000, 500);
  const seenImageUrls = new TtlSet(60 * 60_000, 500);
  const recentImageBuffers = new Map();
  const recentChatHistory = [];
  const activity = { lastAt: Date.now(), messages: 0, images: 0 };
  let lastThreadWarn = 0;

  /** Chat content only counts while the tab shows the configured group (a manual thread switch must not feed codes in). */
  function onConfiguredThread() {
    const wanted = threadIdOf(getConfig().messenger_group_url);
    if (!wanted) return true;
    if (threadIdOf(messengerPage.url()) === wanted) return true;
    if (Date.now() - lastThreadWarn > 60_000) {
      lastThreadWarn = Date.now();
      log.warn(`⚠️ [MESSENGER] A fül nem a beállított csoportot mutatja (${messengerPage.url()}), az üzenetek figyelmen kívül maradnak.`);
    }
    return false;
  }

  async function submitQr(url) {
    const ok = await submitQrUrl(moodlePage, url, getConfig());
    notify(ok ? 'Jelenlét rögzítve QR-kóddal.' : 'Egy QR-kód érkezett, de nem sikerült rögzíteni (kihagyva vagy hiba – nézd a logot).', {
      level: ok ? 'success' : 'warn',
    });
    return ok;
  }

  /**
   * Downloads an image URL using Chromium's in-memory response cache first (0ms),
   * falling back to Playwright's request context if needed.
   */
  async function fetchImageBuffer(imgSrc) {
    try {
      if (imgSrc.startsWith('data:image/')) {
        const base64Data = imgSrc.split(',')[1];
        return Buffer.from(base64Data, 'base64');
      }
      if (imgSrc.startsWith('blob:')) {
        const base64 = await messengerPage.evaluate(async (blobUrl) => {
          const res = await fetch(blobUrl);
          const blob = await res.blob();
          return new Promise((resolve) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result.split(',')[1]);
            reader.readAsDataURL(blob);
          });
        }, imgSrc);
        return Buffer.from(base64, 'base64');
      }

      // 1. Instant 0ms hit from Chromium's own network response stream (avoids re-downloading from fbcdn.net)
      const cached = recentImageBuffers.get(imgSrc);
      if (cached) {
        return cached;
      }

      // 2. Fallback HTTP fetch with 10s timeout + 1 retry
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const response = await context.request.get(imgSrc, { timeout: 10000 });
          try {
            if (response.ok()) return await response.body();
          } finally {
            await response.dispose().catch(() => {});
          }
          break;
        } catch (reqErr) {
          if (attempt === 2) throw reqErr;
        }
      }
    } catch (err) {
      log.warn(`[KÉP LETÖLTÉS HIBA] ${err.message}`);
    }
    return null;
  }

  /**
   * Handles a newly detected image in the Messenger chat (< 200ms).
   */
  async function onNewChatImage(imgSrc, bypassSchedule = false) {
    if (!imgSrc || seenImageUrls.has(imgSrc)) return;
    if (isIgnorableMessengerImage(imgSrc)) return;
    if (!bypassSchedule && !onConfiguredThread()) return;

    seenImageUrls.add(imgSrc);
    activity.lastAt = Date.now();
    activity.images++;
    const config = getConfig();

    if (!bypassSchedule) {
      const sched = checkActiveSchedule(config);
      if (!sched.active) {
        log.info(`⏸️ [ALVÓ MÓD - KÉP IGNORÁLVA] ${sched.reason}`);
        return;
      }
    }

    const t0 = Date.now();
    const buffer = await fetchImageBuffer(imgSrc);
    if (!buffer) return;

    const decoded = await decodeQrFromBuffer(buffer);
    const decodeMs = Date.now() - t0;

    if (decoded) {
      log.info(`\n📸 [QR DETEKTÁLVA - ${decodeMs}ms] Tartalom: ${decoded}`);
      if (/^https?:\/\//i.test(decoded)) {
        await submitQr(decoded);
      } else if (/^[A-Za-z0-9]{6}$/.test(decoded)) {
        log.info(`🔑 [QR 6-JEGYŰ KÓD] A QR kód egy 6 jegyű kódot rejtett: ${decoded}`);
        codes.submit(decoded, { source: 'qr' });
      }
    }
  }


  /**
   * Handles a newly detected text message in the Messenger chat.
   */
  async function onNewChatMessage(text, bypassSchedule = false) {
    const clean = text.trim();
    if (!clean || seenTexts.has(clean)) return;
    if (!bypassSchedule && !onConfiguredThread()) return;
    seenTexts.add(clean);
    activity.lastAt = Date.now();
    activity.messages++;
    const config = getConfig();

    recentChatHistory.push(clean);
    if (recentChatHistory.length > 6) recentChatHistory.shift();

    if (!bypassSchedule) {
      const sched = checkActiveSchedule(config);
      if (!sched.active) {
        log.info(`⏸️ [ALVÓ MÓD - ÜZENET IGNORÁLVA] "${clean}" | ${sched.reason}`);
        return;
      }
    }

    log.info(`💬 [ÚJ ÜZENET] "${clean}"`);

    // Check if someone pasted a direct Moodle attendance link in chat
    const linkMatch = clean.match(/https?:\/\/\S+mod\/attendance\/\S+/i);
    if (linkMatch) {
      log.info(`🔗 [ATTENDANCE LINK CHATBEN] ${linkMatch[0]}`);
      await submitQr(linkMatch[0]);
      return;
    }

    const code = await extractSixCharCode(clean, recentChatHistory);
    if (code) {
      log.info(`🎯 [6-JEGYŰ KÓD AZONOSÍTVA] -> "${code}"`);
      codes.submit(code, { source: 'chat' });
    }
  }

  return {
    onNewChatImage,
    onNewChatMessage,
    submitQr,
    activity,
    recentImageBuffers,
    forgetText: (text) => seenTexts.delete(text.trim()),
    isIgnorableImage: isIgnorableMessengerImage,
  };
}

/**
 * Injects a real-time MutationObserver into the Messenger tab so new messages/images
 * trigger Node.js callbacks in < 50ms without polling delay.
 */
export async function attachMessengerObserver(messengerPage, handlers) {
  const { recentImageBuffers } = handlers;
  // Capture non-avatar images directly from Chromium's network stream so fetchImageBuffer takes 0ms
  messengerPage.on('response', async (res) => {
    try {
      const url = res.url();
      if (!url.startsWith('http') || isIgnorableMessengerImage(url)) return;
      const ct = res.headers()['content-type'] || '';
      if (res.request().resourceType() !== 'image' && !ct.startsWith('image/')) return;
      if (!res.ok()) return;
      const body = await res.body();
      if (body && body.length > 500) {
        recentImageBuffers.set(url, body);
        if (recentImageBuffers.size > 40) {
          const oldestKey = recentImageBuffers.keys().next().value;
          recentImageBuffers.delete(oldestKey);
        }
      }
    } catch {}
  });

  await messengerPage.exposeFunction('__botOnNewText', (text) => {
    handlers.onNewChatMessage(text, false).catch((err) => log.error(`[ÜZENET KEZELÉS HIBA] ${err.message}`));
  });

  await messengerPage.exposeFunction('__botOnNewImage', (src) => {
    handlers.onNewChatImage(src, false).catch((err) => log.error(`[KÉP KEZELÉS HIBA] ${err.message}`));
  });

  const setupObserverScript = () => {
    if (window.__attendanceObserverActive) return;
    window.__attendanceObserverActive = true;

    const seenTextNodes = new WeakSet();
    const seenImgSrcs = new Set();

    const markExisting = () => {
      document.querySelectorAll('div[dir="auto"]').forEach((el) => seenTextNodes.add(el));
      document.querySelectorAll('img[src]').forEach((img) => {
        if (img.src) seenImgSrcs.add(img.src);
      });
    };

    setTimeout(() => {
      markExisting();
      console.log('[Bot Observer] Kezdeti üzenetek megjegyezve, élő figyelés aktív!');

      const scanNode = (root) => {
        if (!root || !root.querySelectorAll) return;
        // Ignore the left sidebar conversation list so other chats' previews/avatars never fire
        if (root.closest?.('[role="navigation"]')) return;

        const imgs = root.matches?.('img[src]') ? [root] : [...root.querySelectorAll('img[src]')];
        for (const img of imgs) {
          if (img.closest('[role="navigation"]')) continue;
          const checkImg = () => {
            if (
              img.src &&
              !seenImgSrcs.has(img.src) &&
              img.naturalWidth >= 120 &&
              img.naturalHeight >= 120
            ) {
              seenImgSrcs.add(img.src);
              window.__botOnNewImage(img.src);
            }
          };
          if (img.complete && img.naturalWidth > 0) checkImg();
          else img.addEventListener('load', checkImg, { once: true });
        }

        const textDivs = root.matches?.('div[dir="auto"]')
          ? [root]
          : [...root.querySelectorAll('div[dir="auto"]')];
        for (const div of textDivs) {
          if (seenTextNodes.has(div) || div.closest('[role="navigation"]')) continue;
          seenTextNodes.add(div);
          const txt = (div.innerText || '').trim();
          if (txt && txt.length >= 2 && txt.length <= 300) {
            window.__botOnNewText(txt);
          }
        }
      };

      const observer = new MutationObserver((mutations) => {
        for (const m of mutations) {
          for (const node of m.addedNodes) {
            scanNode(node);
          }
          if (m.type === 'attributes' && m.target?.tagName === 'IMG') {
            scanNode(m.target);
          }
        }
      });

      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src'],
      });
    }, 3500);
  };

  await messengerPage.addInitScript(setupObserverScript);
  await messengerPage.evaluate(setupObserverScript).catch(() => {});
}
