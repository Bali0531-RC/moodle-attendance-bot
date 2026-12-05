import fs from 'node:fs';
import readline from 'node:readline';
import { decodeQrFromBuffer } from './qr.js';
import { getAiCredentials, loginGitHubCopilotDeviceFlow } from './extractor.js';
import { checkActiveSchedule } from './schedule.js';
import { loadSavedPasskeys } from './passkey.js';
import { hasValidMessengerSession, savePortableAuthState } from './auth-state.js';
import { syncNeptunIcsToConfig } from './sync-ics.js';
import { setConfig } from './config.js';
import { notificationChannels } from './notify.js';
import { log } from './logger.js';

/**
 * Interactive CLI menu so you can test simulated messages, QR images, or export auth state anytime!
 */
export function startInteractiveCli({ context, messengerPage, moodlePage, passkeyManager, handlers, codes, getConfig, shutdown }) {
  const aiCreds = getAiCredentials();
  const sched = checkActiveSchedule(getConfig());
  const passkeys = loadSavedPasskeys();
  const channels = notificationChannels();

  console.log('\n============================================================');
  console.log('🤖 MOODLE ATTENDANCE BOT FUT ÉS FIGYEL!');
  console.log(`🧠 AI Motor:       ${aiCreds ? `${aiCreds.provider} (AKTÍV ✅)` : 'Csak Regex'}`);
  console.log(`🔑 Virtuális 2FA:  ${passkeys.length} db mentett Passkey (.passkeys.json)`);
  console.log(`🔔 Értesítések:    ${channels.length ? channels.join(', ') : 'nincs beállítva (.env: TELEGRAM_* / DISCORD_WEBHOOK_URL / NTFY_URL)'}`);
  console.log(`⏰ Órarend státusz: ${sched.active ? '🟢 AKTÍV' : '🟡 ALVÓ MÓD'} -> ${sched.reason}`);
  console.log('------------------------------------------------------------');

  if (!process.stdin.isTTY) {
    console.log('🤖 [SZERVER MÓD] Háttérben (non-interactive) futás aktív 0-24!');
    console.log('============================================================\n');
    return;
  }

  console.log('Parancsok a terminálban:');
  console.log('  • sync-ics [neptun_ics_url]           -> Neptun .ics órarend (A/B hét) importálása a config.json-ba!');
  console.log('  • passkey-register                    -> Megnyitja a Facebook Passkey beállítást új kulcs regisztrálásához!');
  console.log('  • passkey-list                        -> Kilistázza az elmentett virtuális Passkey-eket (.passkeys.json)');
  console.log('  • save                                -> Kimenti az auth.json-t és a Passkey-eket szerverre költöztetéshez');
  console.log('  • copilot-login                       -> Új GitHub Copilot fiók beléptetése (nem hivatalos mód!)');
  console.log('  • codes                               -> Futó / ütemezett kód-feladatok listája (párhuzamos próbák)');
  console.log('  • cancel <kód>                        -> Egy kód feladatának leállítása');
  console.log('  • Bármilyen szöveg (pl. "kód: AB12CD") -> Szimulál egy Messenger üzenetet (idősávtól függetlenül!)');
  console.log('  • qr /eleresi/ut/kep.png              -> Letesztel egy QR kódos képfájlt');
  console.log('  • status                              -> Ellenőrzi a belépett füleket és a Messenger sütiket');
  console.log('  • exit                                -> Mentés és kilépés');
  console.log('============================================================\n');

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  rl.on('line', async (line) => {
    const input = line.trim();
    if (!input) return;

    try {
      if (input === 'sync-ics' || input.startsWith('sync-ics ')) {
        const argUrl = input.slice(8).trim() || undefined;
        try {
          setConfig(await syncNeptunIcsToConfig(argUrl));
        } catch (err) {
          log.error(`❌ [ICS HIBA] ${err.message}`);
        }
        return;
      }

      if (input === 'passkey-register') {
        console.log('🔑 Facebook Accounts Center (Passkey/Jelkulcs létrehozás) megnyitása az 1. fülön...');
        console.log('👉 Ha a Meta biztonsági ellenőrzést kér előtte (pl. meglévő Passkey QR kód), nyomj a "Cancel" -> "Próbálkozás másik módszerrel" (jelszó) gombra!');
        console.log('👉 Utána kattints a "Create passkey / Jelkulcs létrehozása" gombra, és a bot azonnal elmenti a .passkeys.json-ba!');
        await messengerPage.bringToFront().catch(() => {});
        await messengerPage
          .goto('https://accountscenter.facebook.com/password_and_security/passkeys', { waitUntil: 'domcontentloaded' })
          .catch(() => {});
        return;
      }

      if (input === 'passkey-list') {
        if (passkeyManager?.sync) await passkeyManager.sync();
        const list = loadSavedPasskeys();
        console.log(`🔑 Elmentett Passkey-ek (${list.length} db):`);
        for (const pk of list) {
          console.log(`   • Domain (rpId): ${pk.rpId} | Credential ID: ${pk.credentialId?.slice(0, 22)}... | SignCount: ${pk.signCount}`);
        }
        return;
      }

      if (input === 'save' || input === 'export') {
        if (passkeyManager?.sync) await passkeyManager.sync();
        await savePortableAuthState(context, true);
        return;
      }

      if (input === 'copilot-login') {
        await loginGitHubCopilotDeviceFlow();
        return;
      }

      if (input === 'codes') {
        const jobs = codes.describe();
        if (jobs.length === 0) console.log('📭 Nincs kód-feladat.');
        for (const j of jobs) {
          console.log(`   • ${j.code}  [${j.state}]  érkezett: ${j.receivedAt}${j.nextHourAt ? `  következő egész óra: ${j.nextHourAt}` : ''}${j.result ? `  eredmény: ${j.result}` : ''}`);
        }
        return;
      }

      if (input.startsWith('cancel ')) {
        const code = input.slice(7).trim();
        console.log(codes.cancel(code) ? `🛑 "${code}" leállítva.` : `❌ Nincs ilyen kód-feladat: ${code}`);
        return;
      }

      if (input === 'exit' || input === 'quit') {
        await shutdown('exit');
        return;
      }

      if (input === 'status') {
        const currentSched = checkActiveSchedule(getConfig());
        const fbValid = await hasValidMessengerSession(context);
        const pks = loadSavedPasskeys();
        console.log(`📌 Messenger fül URL:    ${messengerPage.url()}`);
        console.log(`📌 Messenger Session:    ${fbValid ? '🟢 BELÉPVE (c_user & xs OK)' : '🔴 KIJELENTKEZVE!'}`);
        console.log(`📌 Virtuális Passkey-ek: ${pks.length} db aktív (.passkeys.json)`);
        console.log(`📌 Moodle fül URL:       ${moodlePage.url()}`);
        console.log(`📌 Futó kód-feladatok:   ${codes.activeJobs.length}`);
        console.log(`⏰ Órarend státusz:      ${currentSched.active ? '🟢 AKTÍV' : '🟡 ALVÓ MÓD'} (${currentSched.reason})`);
        return;
      }

      if (input.startsWith('qr ')) {
        const filePath = input.slice(3).trim();
        if (!fs.existsSync(filePath)) {
          console.log(`❌ Nem található fájl: ${filePath}`);
          return;
        }
        const t0 = Date.now();
        const decoded = await decodeQrFromBuffer(fs.readFileSync(filePath));
        console.log(`📸 [TESZT QR - ${Date.now() - t0}ms] Dekódolt érték: ${decoded || 'NEM TALÁLHATÓ QR'}`);
        if (decoded && /^https?:\/\//i.test(decoded)) await handlers.submitQr(decoded);
        return;
      }

      handlers.forgetText(input);
      await handlers.onNewChatMessage(input, true);
    } catch (err) {
      log.error(`[CLI HIBA] ${err.message}`);
    }
  });

  rl.on('close', () => {
    // stdin closed (e.g. docker without -t): keep running in server mode
  });
}
