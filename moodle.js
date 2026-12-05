import { checkCourseSchedule } from './schedule.js';
import { realAttendanceUrls } from './config.js';
import { log } from './logger.js';
import { Mutex, sleep } from './util.js';

/**
 * Handles Moodle Attendance submission for both:
 * 1. Fast QR Code URLs (<15s rotating token or direct qrpass link) with:
 *    - `sessid` deduplication (never submits the same session twice)
 *    - Pre-flight `sessid` -> Course resolution (`course_schedules` check BEFORE recording attendance!)
 *    - Instant priority (preempts any running 6-character code search)
 * 2. 6-character password scanning across configured course Attendance links (filtered by `course_schedules` + -10 min pre-class retry)
 * 3. Automatic KCA / Microsoft SSO session recovery if Moodle logs out
 */

const SUBMIT_LINK_SELECTORS = [
  'a:has-text("Submit attendance")',
  'a:has-text("Jelenlét rögzítése")',
  'a:has-text("Jelenlét leadása")',
  'a[href*="mod/attendance/attendance.php?sessid="]',
];

const PRESENT_LABELS = ['Present', 'Jelen', 'Jelenlévő', 'Anwesend', 'Részvétel'];

// Session deduplication & concurrency locks
const completedSessionIds = new Set();
const inFlightSessionIds = new Set();
const sessionToCourseCache = new Map(); // sessid -> { attendanceId, courseId, title }
let qrPreemptCount = 0; // > 0 whenever a high-priority QR submission is running

/**
 * The shared "main" Moodle tab is used by QR submissions, session probes and the keep-alive.
 * Everything that navigates it must go through this lock so they never yank the page away from each other.
 * (6-character code jobs use their own tabs, so they run fully in parallel.)
 */
const mainPageLock = new Mutex();
export function withMainPageLock(fn) {
  return mainPageLock.run(fn);
}

/**
 * Chat content is untrusted: only ever hand the authenticated Moodle tab an attendance URL on the configured Moodle origin.
 */
export function isTrustedAttendanceUrl(url, config = {}) {
  try {
    const target = new URL(url);
    if (!/^https?:$/.test(target.protocol) || !config.moodle_base_url) return false;
    return target.origin === new URL(config.moodle_base_url).origin && target.pathname.includes('/mod/attendance/');
  } catch {
    return false;
  }
}

export function isQrRunning() {
  return qrPreemptCount > 0;
}

/**
 * Extracts the exact notification / alert / main status message shown on the Moodle page.
 */
async function inspectMoodlePageOutcome(page) {
  try {
    const info = await page.evaluate(() => {
      const heading =
        document.querySelector('#region-main h2, #region-main h1, .page-header-headings h1')?.innerText?.trim() || '';
      const alerts = [
        ...document.querySelectorAll(
          '.alert, .errormessage, .box.errorbox, .notification, [role="alert"], #user-notifications'
        ),
      ]
        .map((el) => el.innerText.replace(/\s+/g, ' ').trim())
        .filter(Boolean);

      const errorAlerts = [
        ...document.querySelectorAll(
          '.alert-danger, .alert-error, .alert-warning, .errormessage, .box.errorbox, .invalid-feedback, .form-control-feedback, [id^="id_error_"]'
        ),
      ]
        .map((el) => el.innerText.replace(/\s+/g, ' ').trim())
        .filter(Boolean);

      const mainText = (
        document.querySelector('#region-main, [role="main"]')?.innerText ||
        document.body?.innerText ||
        ''
      )
        .replace(/További tájékoztatás erről a hibáról|More information about this error/gi, '')
        .replace(/\s+/g, ' ')
        .trim();

      return { heading, alerts, errorAlerts, mainText: mainText.slice(0, 350) };
    });

    const combined = `${info.heading} | ${info.alerts.join(' | ')} | ${info.mainText}`;
    const cleanSummary =
      info.alerts.length > 0
        ? `${info.heading ? info.heading + ': ' : ''}${info.alerts.join(' | ')}`
        : info.mainText.slice(0, 180);

    if (/attendance in this session has been recorded|jelenléte.*rögzítve|sikeresen rögzít/i.test(combined)) {
      return { status: 'recorded', success: true, message: cleanSummary };
    }

    if (/nem módosíthat már rögzített jelenlétet|already.*recorded|cannot.*modify|már rögzített/i.test(combined)) {
      return { status: 'already_recorded', success: true, message: cleanSummary };
    }

    // Errors are only trusted when they come from Moodle's error elements (or the page heading) –
    // never from arbitrary page text, so a course description containing "closed" can't fake a failure.
    const errorText = [info.heading, ...(info.errorAlerts ?? info.alerts)].join(' | ');
    if (
      /incorrect|helytelen|hibás|invalid|expired|lejárt|nem érvényes|érvénytelen|not allowed|nincs jogosultság|closed|lezárult|wrong/i.test(
        errorText
      )
    ) {
      const wrongCode =
        /(incorrect|helytelen|hibás|invalid|wrong|érvénytelen|nem megfelel)[^|]{0,40}(password|jelszó|kód|code)|(password|jelszó|kód|code)[^|]{0,40}(incorrect|helytelen|hibás|invalid|wrong|érvénytelen)/i.test(
          errorText
        );
      return { status: 'error', success: false, wrongCode, message: cleanSummary };
    }

    return { status: 'unknown', success: false, message: cleanSummary };
  } catch (err) {
    return { status: 'unknown', success: false, message: err.message };
  }
}

function parseCourseInfoFromHtml(html) {
  if (!html) return null;
  const cfgInstMatch = html.match(/"contextInstanceId"\s*:\s*(\d+)/);
  const cfgCourseMatch = html.match(/"courseId"\s*:\s*(\d+)/);
  const attMatches = [...html.matchAll(/mod\/attendance\/view\.php\?id=(\d+)/gi)].map((m) => m[1]);
  const courseMatches = [...html.matchAll(/course\/view\.php\?id=(\d+)/gi)].map((m) => m[1]);
  const titleMatch = html.match(/<title>([^<]+)<\/title>/i);

  const rawAttId = cfgInstMatch && cfgInstMatch[1] !== '0' ? cfgInstMatch[1] : attMatches[0] || null;
  const rawCourseId =
    cfgCourseMatch && cfgCourseMatch[1] !== '0' && cfgCourseMatch[1] !== '1'
      ? cfgCourseMatch[1]
      : courseMatches[0] || null;

  if (!rawAttId && !rawCourseId) return null;
  return {
    attendanceId: rawAttId,
    courseId: rawCourseId,
    title: titleMatch ? titleMatch[1].trim() : '',
  };
}

/**
 * Resolves which Moodle Attendance module (`view.php?id=...`) and Course (`course/view.php?id=...`)
 * a given `sessid` belongs to WITHOUT submitting `qrpass`!
 * 1. Fast path (~80ms): Background HTTP GET (`context.request.get`) reading HTML even on 404 Moodle exception pages!
 * 2. Fallback (~350ms): If MoodleSession had timed out and redirected to Microsoft OIDC `form_post`,
 *    navigates `moodlePage` to `probeUrl` (NO `qrpass` -> safe, never records attendance!), completes SSO auto-login, and reads `M.cfg.contextInstanceId`.
 */
async function resolveCourseFromSessId(moodlePage, qrUrl, sessId) {
  if (!sessId) return null;
  if (sessionToCourseCache.has(sessId)) {
    return sessionToCourseCache.get(sessId);
  }

  const parsed = new URL(qrUrl);
  // Probe URL has ONLY sessid (qrpass is stripped so Moodle NEVER records attendance on this request!)
  const probeUrl = `${parsed.origin}${parsed.pathname}?sessid=${encodeURIComponent(sessId)}`;

  // 1. Fast HTTP probe (note: do NOT reject non-200 status, because Moodle error pages have HTTP 404 but STILL contain M.cfg.contextInstanceId!)
  try {
    const response = await moodlePage.context().request.get(probeUrl, { timeout: 3500 });
    const html = await response.text();
    const info = parseCourseInfoFromHtml(html);
    if (info && (info.attendanceId || info.courseId)) {
      sessionToCourseCache.set(sessId, info);
      return info;
    }
  } catch {}

  // 2. Browser fallback: if MoodleSession expired, `request.get` hits Microsoft OIDC `response_mode=form_post` (which needs browser JS auto-submit)
  try {
    log.info(`🔄 [SESSID FELOLDÁS] Session frissítés és tárgy azonosítása böngészőben (qrpass nélkül): sessid=${sessId}...`);
    await moodlePage.goto(probeUrl, { waitUntil: 'domcontentloaded', timeout: 10000 });
    await ensureMoodleLoggedIn(moodlePage, probeUrl);

    // Wait briefly if Microsoft OIDC form_post is still redirecting back to Moodle
    if (moodlePage.url().includes('microsoftonline.com')) {
      await moodlePage.waitForURL((u) => !u.href.includes('microsoftonline.com'), { timeout: 8000 }).catch(() => {});
    }

    const liveHtml = await moodlePage.content();
    const info = parseCourseInfoFromHtml(liveHtml);
    if (info && (info.attendanceId || info.courseId)) {
      sessionToCourseCache.set(sessId, info);
      return info;
    }
  } catch (err) {
    log.warn(`⚠️ [SESSID FELOLDÁS HIBA] ${err.message}`);
  }

  return null;
}

/**
 * Automatically detects if Moodle redirected to a login page (or guest state `userId: 0`) and clicks through KCA / Microsoft SSO.
 */
export async function ensureMoodleLoggedIn(page, targetUrlAfterLogin = null) {
  try {
    // If Microsoft OIDC `form_post` auto-submit is currently in flight, let it finish first
    if (page.url().includes('login.microsoftonline.com')) {
      await page.waitForTimeout(1200);
    }

    const currentUrl = page.url();
    const isGuestOrLoggedOut = await page
      .evaluate(() => window.M?.cfg?.userId === 0)
      .catch(() => false);

    const isLoginPage =
      isGuestOrLoggedOut ||
      currentUrl.includes('/login/') ||
      currentUrl.includes('login.microsoftonline.com') ||
      (await page.locator('a[href*="auth/oidc"], a[href*="login/index.php"], .login-container').count()) > 0;

    if (!isLoginPage) return true;

    log.info('🔐 [KCA AUTO-LOGIN] Moodle bejelentkezési oldal / lejárt session észlelve, automatikus KCA/Microsoft beléptetés...');

    const kcaButtonSelectors = [
      'a[href*="auth/oidc"]',
      'a[href*="auth/oauth2"]',
      'a[href*="auth/shibboleth"]',
      'a:has-text("KCA")',
      'a:has-text("Microsoft")',
      'a:has-text("Office 365")',
      'a:has-text(" Központi ")',
      '.potentialidp a',
      'a[href*="/login/index.php"]',
    ];

    for (const sel of kcaButtonSelectors) {
      const btn = page.locator(sel).first();
      if ((await btn.count()) > 0 && (await btn.isVisible())) {
        log.info(`   -> Kattintás a belépés gombra: ${sel}`);
        await Promise.all([
          page.waitForLoadState('domcontentloaded', { timeout: 12000 }).catch(() => {}),
          btn.click(),
        ]);
        break;
      }
    }

    // Check again in case clicking /login/index.php revealed the KCA button on the login page
    for (const sel of kcaButtonSelectors.slice(0, 8)) {
      const btn = page.locator(sel).first();
      if ((await btn.count()) > 0 && (await btn.isVisible())) {
        log.info(`   -> Kattintás a KCA / SSO gombra: ${sel}`);
        await Promise.all([
          page.waitForLoadState('domcontentloaded', { timeout: 12000 }).catch(() => {}),
          btn.click(),
        ]);
        break;
      }
    }

    if (page.url().includes('login.microsoftonline.com')) {
      await page.waitForTimeout(800);
      const accountTile = page
        .locator('div[data-test-id], .table[role="button"], div.tile-container div[role="listitem"]')
        .first();
      if ((await accountTile.count()) > 0 && (await accountTile.isVisible())) {
        log.info('   -> Microsoft fiók kiválasztása...');
        await Promise.all([
          page.waitForLoadState('domcontentloaded', { timeout: 12000 }).catch(() => {}),
          accountTile.click(),
        ]);
      }

      const staySignedInBtn = page
        .locator('#idSIButton9, input[type="submit"][value="Yes"], input[type="submit"][value="Igen"]')
        .first();
      if ((await staySignedInBtn.count()) > 0 && (await staySignedInBtn.isVisible())) {
        log.info('   -> "Bejelentkezve marad? -> Igen" elfogadása...');
        await Promise.all([
          page.waitForLoadState('domcontentloaded', { timeout: 12000 }).catch(() => {}),
          staySignedInBtn.click(),
        ]);
      }

      // Wait for OIDC form_post redirect back to Moodle
      await page.waitForURL((u) => !u.href.includes('microsoftonline.com'), { timeout: 8000 }).catch(() => {});
    }

    if (targetUrlAfterLogin && !page.url().includes(targetUrlAfterLogin)) {
      await page.goto(targetUrlAfterLogin, { waitUntil: 'domcontentloaded', timeout: 10000 });
    }

    log.info('✅ [KCA AUTO-LOGIN] Sikeres visszalépés!');
    return true;
  } catch (err) {
    log.warn(`⚠️ [KCA AUTO-LOGIN] Hiba a visszaléptetés közben: ${err.message}`);
    return false;
  }
}

/**
 * Helper: On an open Moodle attendance.php form page, checks page status first,
 * or fills password (if needed), selects "Present" radio button (if present), and clicks Save.
 */
async function fillAttendanceFormIfPresent(page, code = null) {
  try {
    const initialOutcome = await inspectMoodlePageOutcome(page);
    const submitBtn = page
      .locator(
        'input[name="submitbutton"], button[name="submitbutton"], form[action*="attendance.php"] input[type="submit"], form[action*="attendance.php"] button[type="submit"]'
      )
      .first();

    const hasForm = (await submitBtn.count()) > 0 && (await submitBtn.isVisible());

    if (!hasForm) {
      if (initialOutcome.success) {
        return {
          success: true,
          status: initialOutcome.status,
          detail: `Moodle válasz: "${initialOutcome.message}"`,
        };
      }
      return {
        success: false,
        status: initialOutcome.status,
        detail: `Nincs kitölthető űrlap. Moodle üzenet: "${initialOutcome.message}"`,
      };
    }

    const passInput = page
      .locator(
        'input[name="studentpassword"], input[name="qrpass"], input#id_studentpassword, input[type="password"], input[name*="pass" i]'
      )
      .first();

    if (code) {
      if ((await passInput.count()) === 0 || !(await passInput.isVisible())) {
        return { success: false, status: 'error', detail: 'Nem található kitölthető jelszómező az űrlapon.' };
      }
      await passInput.fill(code);
    }

    let radioSelected = false;
    for (const labelText of PRESENT_LABELS) {
      const label = page.locator(`label:has-text("${labelText}")`).first();
      if ((await label.count()) > 0) {
        await label.click();
        radioSelected = true;
        break;
      }
    }

    if (!radioSelected) {
      const firstStatusRadio = page
        .locator('input[type="radio"][name="status"], form[action*="attendance.php"] input[type="radio"]')
        .first();
      if ((await firstStatusRadio.count()) > 0) {
        await firstStatusRadio.check();
        radioSelected = true;
      }
    }

    await Promise.all([
      page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {}),
      submitBtn.click(),
    ]);

    const afterOutcome = await inspectMoodlePageOutcome(page);
    if (!afterOutcome.success) {
      return {
        success: false,
        status: afterOutcome.status,
        rejected: Boolean(afterOutcome.wrongCode),
        detail: `A Moodle nem erősítette meg a mentést. Válasz: "${afterOutcome.message}"`,
      };
    }

    return {
      success: true,
      status: afterOutcome.status,
      detail: `Moodle megerősítés: "${afterOutcome.message}"`,
    };
  } catch (err) {
    return { success: false, status: 'error', detail: `Hiba az űrlap kitöltésekor: ${err.message}` };
  }
}

/**
 * FAST PATH (< 1 sec) with Priority, Deduplication, and Course Schedule Verification!
 */
export async function submitQrUrl(moodlePage, qrUrl, config = {}) {
  if (!isTrustedAttendanceUrl(qrUrl, config)) {
    log.warn(`🛑 [QR SKIPPELVE - NEM MEGBÍZHATÓ URL] Csak a moodle_base_url (${config.moodle_base_url || 'nincs megadva'}) alatti /mod/attendance/ linkek engedélyezettek, kihagyva.`);
    return false;
  }
  const sessMatch = qrUrl.match(/[?&]sessid=(\d+)/i);
  const sessId = sessMatch ? sessMatch[1] : null;

  // 1. Deduplication check: if this sessid was already recorded or is currently being opened, skip immediately!
  if (sessId && completedSessionIds.has(sessId)) {
    log.info(
      `⏭️ [QR DEDUPE] A(z) sessid=${sessId} órára már rögzítve van a jelenléted, további QR kód átugrása!`
    );
    return true;
  }
  if (sessId && inFlightSessionIds.has(sessId)) {
    log.info(`⏭️ [QR DEDUPE] A(z) sessid=${sessId} megnyitása már folyamatban van, duplikált kérés átugrása!`);
    return false;
  }

  if (sessId) inFlightSessionIds.add(sessId);
  qrPreemptCount++;

  const t0 = Date.now();
  try {
    return await withMainPageLock(async () => {
      // 2. Verify via `sessid` that:
      //    a) The QR belongs to one of the user's configured `attendance_urls` (prevents submitting attendance for pre-completed courses like Prog 1!)
      //    b) If the course has `course_schedules` restrictions, we are currently inside the user's group time window!
      if (sessId) {
        const configuredIds = new Set(
          realAttendanceUrls(config)
            .map((u) => u.match(/[?&]id=(\d+)/i)?.[1])
            .filter(Boolean)
        );
        const hasCourseSchedules =
          config.course_schedules && Object.keys(config.course_schedules).length > 0;

        if (configuredIds.size > 0 || hasCourseSchedules) {
          const courseInfo = await resolveCourseFromSessId(moodlePage, qrUrl, sessId);
          const attId = courseInfo?.attendanceId;
          const checkId = attId || courseInfo?.courseId;

          // Strict fail-closed protection: if `attendance_urls` whitelist is configured, NEVER submit a QR whose course couldn't be verified!
          if (configuredIds.size > 0) {
            if (!attId) {
              log.warn(
                `\n🛑 [QR SKIPPELVE - ISMERETLEN TÁRGY!] sessid=${sessId} -> Nem sikerült azonosítani a tárgyat (vagy nincs hozzáférésed a kurzushoz), biztonsági okból kihagyva!`
              );
              return false;
            }
            if (!configuredIds.has(String(attId))) {
              log.info(
                `\n🛑 [QR SKIPPELVE - NINCS A TÁRGYAID KÖZÖTT!] sessid=${sessId} -> Attendance ID: ${attId} (Course ID: ${courseInfo.courseId})\n   Indok: Ez a tárgy nincs benne az attendance_urls listádban (pl. előteljesített / nem felvett tárgy)!`
              );
              return false;
            }
          }

          // 2/B: Check `course_schedules` (including A/B week exact dates & -15 min pre-class buffer)
          if (hasCourseSchedules && checkId) {
            const courseCheck = checkCourseSchedule(config, checkId);
            if (!courseCheck.allowed) {
              log.info(
                `\n🛑 [QR SKIPPELVE - MÁS CSOPORT ÓRÁJA!] sessid=${sessId} -> Tárgy ID: ${checkId}\n   Indok: ${courseCheck.reason}`
              );
              return false;
            } else if (courseCheck.courseName) {
              log.info(`✅ [CSOPORT ELLENŐRZÉS OK] ${courseCheck.reason}`);
            }
          }
        }
      }

      log.info(`\n⚡ [QR-GYORSÍTÓ] Link megnyitása: ${qrUrl}`);
      await moodlePage.goto(qrUrl, { waitUntil: 'domcontentloaded', timeout: 8000 });
      await ensureMoodleLoggedIn(moodlePage, qrUrl);

      const urlCodeMatch = qrUrl.match(/[?&](?:qrpass|studentpassword|pass)=([^&]+)/i);
      const extractedCode = urlCodeMatch ? decodeURIComponent(urlCodeMatch[1]) : null;

      const res = await fillAttendanceFormIfPresent(moodlePage, extractedCode);
      const elapsed = ((Date.now() - t0) / 1000).toFixed(2);

      if (res.status === 'already_recorded') {
        if (sessId) completedSessionIds.add(sessId);
        log.info(`ℹ️ [QR Megerősítve - ${elapsed}s] ${res.detail}`);
      } else if (res.success) {
        if (sessId) completedSessionIds.add(sessId);
        log.info(`✅ [QR SIKER - ${elapsed}s] ${res.detail}`);
      } else {
        log.warn(`⚠️ [QR ELUTASÍTVA / HIBA - ${elapsed}s] ${res.detail}`);
      }
      return res.success;
    });
  } catch (err) {
    log.error(`❌ [QR HIBA] Nem sikerült megnyitni a QR linket: ${err.message}`);
    return false;
  } finally {
    if (sessId) inFlightSessionIds.delete(sessId);
    qrPreemptCount = Math.max(0, qrPreemptCount - 1);
  }
}

/**
 * 6-CHAR CODE PATH – ONE pass: opens every eligible course (skipping courses outside their `course_schedules` window)
 * on the given tab and tries `code` wherever an attendance form is open.
 *
 * It runs on a tab of its own, so any number of codes can be tried in parallel with each other and with QR submissions.
 * Retrying / scheduling lives in `CodeManager` (codes.js).
 *
 * @returns {Promise<{success: boolean, rejected?: boolean, allRejected?: boolean, formSeen?: boolean, noEligible?: boolean, fatal?: boolean, aborted?: boolean, reason?: string}>}
 */
export async function attemptCodeAcrossLinks(page, code, config, { signal, attemptNo = 1 } = {}) {
  const urls = realAttendanceUrls(config);

  if (urls.length === 0) {
    log.warn(
      `⚠️ [MOODLE] Kód észlelve (${code}), de még a minta linkek vannak a config.json-ban! Írd át a saját tárgyaid linkjére.`
    );
    return { success: false, fatal: true, reason: 'no-attendance-urls' };
  }

  // Filter out courses that have a restricted group schedule in `course_schedules` and aren't currently active
  const eligibleUrls = [];
  for (const u of urls) {
    const check = checkCourseSchedule(config, u);
    if (check.allowed) {
      eligibleUrls.push(u);
    } else if (attemptNo === 1) {
      log.info(`⏭️ [TÁRGY KIHAGYVA] ${u} -> ${check.reason}`);
    }
  }

  if (eligibleUrls.length === 0) {
    log.info('⏸️ [NINCS AKTÍV TÁRGY] Jelenleg egyik tárgyad sincs a megengedett csoport-idősávban.');
    return { success: false, noEligible: true, reason: 'no-eligible-course' };
  }

  let formsSeen = 0;
  let formsRejected = 0;

  let considered = 0;
  for (const courseUrl of eligibleUrls) {
    if (signal?.aborted) return { success: false, aborted: true, reason: 'cancelled' };

    // The pass can take a while: re-check this course's group window right before touching it.
    if (!checkCourseSchedule(config, courseUrl).allowed) {
      log.info(`⏭️ [TÁRGY KIHAGYVA - IDŐSÁV LEZÁRULT] ${courseUrl}`);
      continue;
    }
    considered++;

    try {
      await page.goto(courseUrl, { waitUntil: 'domcontentloaded', timeout: 10000 });
      await ensureMoodleLoggedIn(page, courseUrl);

      let submitLink = null;
      for (const sel of SUBMIT_LINK_SELECTORS) {
        const loc = page.locator(sel).first();
        if ((await loc.count()) > 0 && (await loc.isVisible())) {
          submitLink = loc;
          break;
        }
      }
      if (!submitLink) continue;

      const href = await submitLink.getAttribute('href');
      const sessMatch = href?.match(/[?&]sessid=(\d+)/i);
      const sessId = sessMatch ? sessMatch[1] : null;

      if (sessId && completedSessionIds.has(sessId)) {
        log.info(`ℹ️ [KORÁBBAN MEGERŐSÍTVE] ${courseUrl} (sessid=${sessId}): más tárgyak keresése folytatódik.`);
        continue;
      }

      // ...and again after navigation / possible SSO login, immediately before submitting.
      if (!checkCourseSchedule(config, courseUrl).allowed) {
        log.info(`⏭️ [TÁRGY KIHAGYVA - IDŐSÁV LEZÁRULT BELÉPÉS KÖZBEN] ${courseUrl}`);
        considered--;
        continue;
      }

      log.info(`🎯 [TALÁLAT] Aktív jelenlét űrlap megtalálva itt: ${courseUrl}`);

      await Promise.all([
        page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {}),
        submitLink.click(),
      ]);

      const res = await fillAttendanceFormIfPresent(page, code);
      formsSeen++;
      if (res.success) {
        if (sessId) completedSessionIds.add(sessId);
        log.info(`🎉 [SIKER] "${code}" -> ${res.detail}`);
        return { success: true, formSeen: true };
      }
      if (res.rejected) formsRejected++;
      log.warn(`⚠️ [FIGYELEM] Űrlap megvolt, de: ${res.detail} (${href})`);
    } catch (err) {
      log.warn(`⚠️ [LINK HIBA] ${courseUrl}: ${err.message}`);
    }
  }

  // "allRejected": every course had an open form and Moodle said the password is wrong everywhere.
  // If some course had no open form yet, the code might still be meant for that one -> not a strike.
  const allRejected = formsSeen > 0 && formsRejected === formsSeen && formsSeen === considered;
  return { success: false, formSeen: formsSeen > 0, rejected: formsRejected > 0, allRejected, reason: 'not-recorded' };
}

/**
 * Convenience wrapper (CLI / tests): retries `attemptCodeAcrossLinks` on ONE tab with the classic
 * `retry_max_attempts` / `retry_if_not_open_seconds` settings. The bot itself uses `CodeManager`.
 */
export async function submitSixCharCodeAcrossLinks(moodlePage, code, config, { signal } = {}) {
  const maxAttempts = config.retry_max_attempts || 35;
  const retryWaitMs = (config.retry_if_not_open_seconds || 20) * 1000;

  for (let attemptNo = 1; attemptNo <= maxAttempts; attemptNo++) {
    log.info(`\n🔍 [KÓD KERESÉS #${attemptNo}/${maxAttempts}] "${code}" próbálása...`);
    const res = await attemptCodeAcrossLinks(moodlePage, code, config, { signal, attemptNo });
    if (res.success) return true;
    if (res.fatal || res.noEligible || res.aborted) return false;
    if (attemptNo < maxAttempts) {
      log.info(`⏳ [BUFFER VÁRAKOZÁS] Nem sikerült megerősített jelenlétet rögzíteni. Újrapróbálás ${retryWaitMs / 1000} mp múlva...`);
      await sleep(retryWaitMs, signal);
    }
  }
  log.error(`❌ [LEJÁRT] Nem sikerült megerősített jelenlétet rögzíteni a(z) "${code}" kóddal.`);
  return false;
}
