import fs from 'node:fs';
import { AUTH_STATE_PATH } from './paths.js';
import { log } from './logger.js';
import { writeSecretFileSync } from './util.js';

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

/** True if a storageState snapshot contains a logged-in Messenger/Facebook session. */
export function snapshotHasMessengerSession(state) {
  const cookies = Array.isArray(state?.cookies) ? state.cookies : [];
  const fb = cookies.filter((c) => /(^|\.)(messenger|facebook)\.com$/.test(c.domain || ''));
  return fb.some((c) => c.name === 'c_user' && c.value) && fb.some((c) => c.name === 'xs' && c.value);
}

/**
 * Exports all cookies + localStorage + IndexedDB (Messenger E2EE keys & Microsoft KCA tokens)
 * into a portable auth.json file.
 *
 * Safety rules:
 *  - The snapshot is taken in memory, so the cookies that are about to be written are the ones validated
 *    (not a state captured later than the check) and the file is replaced atomically with 0600 permissions.
 *  - An automatic save never replaces an existing file with a logged-out snapshot (`force` = explicit `save` command).
 *  - If IndexedDB can't be captured, a complete existing export is NEVER downgraded to a partial one.
 */
export async function savePortableAuthState(context, force = false) {
  try {
    let state;
    let complete = true;
    try {
      state = await context.storageState({ indexedDB: true });
    } catch (err) {
      complete = false;
      log.warn(`⚠️ [MENTÉS] IndexedDB nem exportálható (${err.message}).`);
      state = await context.storageState();
    }

    const validMessenger = snapshotHasMessengerSession(state);
    const exists = fs.existsSync(AUTH_STATE_PATH);

    if (!validMessenger && !force && exists) {
      log.warn(
        '⚠️ [MENTÉS MEGTAGADVA] A Messenger jelenleg nincs belépve (hiányzik a c_user/xs süti), ezért NEM írjuk felül a meglévő auth.json fájlt!'
      );
      return false;
    }
    if (!complete && exists) {
      log.warn('⚠️ [MENTÉS MEGTAGADVA] Csak részleges (IndexedDB nélküli) állapot érhető el, ezért a meglévő teljes auth.json megmarad.');
      return false;
    }

    writeSecretFileSync(AUTH_STATE_PATH, JSON.stringify(state, null, 2));
    log.info(
      `💾 [MENTÉS KÉSZ] Hordozható belépési állapot (Messenger: ${validMessenger ? 'BELÉPVE ✅' : 'NINCS BELÉPVE ⚠️'}${complete ? '' : ', RÉSZLEGES: IndexedDB nélkül'}) elmentve ide: ${AUTH_STATE_PATH}`
    );
    return true;
  } catch (err) {
    log.error(`❌ [MENTÉS HIBA] ${err.message}`);
    return false;
  }
}

/**
 * Restores cookies AND localStorage from auth.json into the persistent context if available.
 *
 * localStorage is restored with an init script that only fills keys that are still missing, so a live profile is
 * never overwritten. IndexedDB (Messenger E2EE keys) cannot be injected into an existing persistent profile by
 * Playwright – to move those, copy the `.browser-profile/` folder together with auth.json.
 */
export async function restorePortableAuthStateIfPresent(context) {
  if (!fs.existsSync(AUTH_STATE_PATH)) return;
  try {
    const state = JSON.parse(fs.readFileSync(AUTH_STATE_PATH, 'utf-8'));
    if (Array.isArray(state.cookies) && state.cookies.length > 0) {
      await context.addCookies(state.cookies);
      const hasFbUser = state.cookies.some((c) => c.name === 'c_user');
      const origins = (state.origins || []).filter((o) => o.origin && Array.isArray(o.localStorage) && o.localStorage.length);
      if (origins.length) {
        const byOrigin = Object.fromEntries(origins.map((o) => [o.origin, o.localStorage]));
        await context.addInitScript((map) => {
          const items = map[location.origin];
          if (!items) return;
          try {
            for (const { name, value } of items) if (localStorage.getItem(name) === null) localStorage.setItem(name, value);
          } catch {}
        }, byOrigin);
      }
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
