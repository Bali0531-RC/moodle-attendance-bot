import fs from 'node:fs';
import { AUTH_STATE_PATH } from './paths.js';
import { log } from './logger.js';
import { restrictPermissions } from './util.js';

/**
 * Checks if the context actually has a logged-in Messenger user cookie (c_user + xs)
 * before overwriting auth.json!
 */
export async function hasValidMessengerSession(context) {
  try {
    const cookies = await context.cookies(['https://www.messenger.com', 'https://www.facebook.com']);
    const hasCUser = cookies.some((c) => c.name === 'c_user' && c.value);
    const hasXs = cookies.some((c) => c.name === 'xs' && c.value);
    return hasCUser && hasXs;
  } catch {
    return false;
  }
}

/**
 * Exports all cookies + localStorage + IndexedDB (Messenger E2EE keys & Microsoft KCA tokens)
 * into a portable auth.json file ONLY IF Messenger is actually logged in (prevents overwriting good auth.json with logged-out state!).
 */
export async function savePortableAuthState(context, force = false) {
  try {
    const validMessenger = await hasValidMessengerSession(context);
    if (!validMessenger && !force && fs.existsSync(AUTH_STATE_PATH)) {
      log.warn(
        '⚠️ [MENTÉS MEGTAGADVA] A Messenger jelenleg nincs belépve (hiányzik a c_user süti), ezért NEM írjuk felül a meglévő auth.json fájlt!'
      );
      return false;
    }

    await context.storageState({ path: AUTH_STATE_PATH, indexedDB: true });
    restrictPermissions(AUTH_STATE_PATH);
    log.info(
      `💾 [MENTÉS KÉSZ] Hordozható belépési állapot (Messenger: ${validMessenger ? 'BELÉPVE ✅' : 'NINCS BELÉPVE ⚠️'}) elmentve ide: ${AUTH_STATE_PATH}`
    );
    return true;
  } catch (err) {
    try {
      await context.storageState({ path: AUTH_STATE_PATH });
      restrictPermissions(AUTH_STATE_PATH);
      log.info(`💾 [MENTÉS KÉSZ] Sütik és localStorage elmentve ide: ${AUTH_STATE_PATH}`);
      return true;
    } catch (e2) {
      log.error(`❌ [MENTÉS HIBA] ${e2.message}`);
      return false;
    }
  }
}

/**
 * Restores cookies from auth.json into the persistent context if available.
 */
export async function restorePortableAuthStateIfPresent(context) {
  if (!fs.existsSync(AUTH_STATE_PATH)) return;
  try {
    const state = JSON.parse(fs.readFileSync(AUTH_STATE_PATH, 'utf-8'));
    if (Array.isArray(state.cookies) && state.cookies.length > 0) {
      await context.addCookies(state.cookies);
      const hasFbUser = state.cookies.some((c) => c.name === 'c_user');
      log.info(
        `🔑 [AUTH BETÖLTVE] ${state.cookies.length} süti betöltve az auth.json-ból (Messenger c_user süti: ${
          hasFbUser ? 'VAN ✅' : 'HIÁNYZIK ❌'
        })!`
      );
    }
  } catch (err) {
    log.warn(`⚠️ [AUTH BETÖLTÉS] Nem sikerült betölteni az auth.json-t: ${err.message}`);
  }
}
