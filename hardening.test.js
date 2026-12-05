import assert from 'node:assert/strict';
import test from 'node:test';
import { validateConfig } from './config.js';
import { isTrustedAttendanceUrl, submitQrUrl } from './moodle.js';
import { threadIdOf } from './messenger.js';
import { snapshotHasMessengerSession } from './auth-state.js';
import { Semaphore } from './util.js';

const cfg = { moodle_base_url: 'https://moodle.uni-pannon.hu' };

test('csak a beállított Moodle origin alatti attendance link megbízható', () => {
  assert.ok(isTrustedAttendanceUrl('https://moodle.uni-pannon.hu/mod/attendance/attendance.php?sessid=1&qrpass=x', cfg));
  assert.ok(!isTrustedAttendanceUrl('https://evil.example/mod/attendance/attendance.php?sessid=1', cfg));
  assert.ok(!isTrustedAttendanceUrl('https://moodle.uni-pannon.hu.evil.example/mod/attendance/x', cfg));
  assert.ok(!isTrustedAttendanceUrl('https://moodle.uni-pannon.hu/my/', cfg));
  assert.ok(!isTrustedAttendanceUrl('javascript:alert(1)', cfg));
  assert.ok(!isTrustedAttendanceUrl('https://moodle.uni-pannon.hu/mod/attendance/x', {}), 'moodle_base_url nélkül fail-closed');
});

test('idegen URL-t a submitQrUrl el sem ér a Moodle fülig', async () => {
  const page = new Proxy({}, { get() { throw new Error('a Moodle fülhez nem szabad nyúlni'); } });
  assert.equal(await submitQrUrl(page, 'https://evil.example/mod/attendance/attendance.php?sessid=1&qrpass=x', cfg), false);
});

test('hourly_retry mezők validálva', () => {
  const bad = validateConfig({ hourly_retry: { enabled: 'yes', duration_minutes: 'oops', interval_seconds: -1 } });
  assert.equal(bad.config, null);
  assert.equal(bad.errors.filter((e) => e.includes('hourly_retry')).length, 3);
  const ok = validateConfig({ hourly_retry: { duration_minutes: 5 } });
  assert.equal(ok.config.hourly_retry.duration_minutes, 5);
  assert.equal(ok.config.hourly_retry.interval_seconds, 5, 'kihagyott mező megtartja az alapértéket');
});

test('Messenger szál azonosítása', () => {
  assert.equal(threadIdOf('https://www.messenger.com/t/123456/'), '123456');
  assert.equal(threadIdOf('https://www.messenger.com/e2ee/t/987?x=1'), '987');
  assert.equal(threadIdOf('https://www.messenger.com/'), null);
});

test('a mentendő pillanatkép Messenger sütijeit ellenőrizzük', () => {
  const cookie = (name, domain = '.messenger.com') => ({ name, value: 'v', domain });
  assert.ok(snapshotHasMessengerSession({ cookies: [cookie('c_user'), cookie('xs')] }));
  assert.ok(!snapshotHasMessengerSession({ cookies: [cookie('c_user')] }));
  assert.ok(!snapshotHasMessengerSession({ cookies: [cookie('c_user', '.example.com'), cookie('xs', '.example.com')] }));
  assert.ok(!snapshotHasMessengerSession({}));
});

test('Semaphore: a limit csökkentése nem tesz ki futó birtokost, a növelés beengedi a várakozót', async () => {
  const sem = new Semaphore(2);
  await sem.acquire();
  await sem.acquire();
  sem.setLimit(1);
  let third = false;
  const p = sem.acquire().then(() => (third = true));
  sem.release();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(third, false, 'used=1, limit=1 -> még vár');
  sem.setLimit(3);
  await p;
  assert.equal(third, true);
});
