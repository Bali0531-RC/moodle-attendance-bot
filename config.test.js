import assert from 'node:assert/strict';
import test from 'node:test';
import { isPlaceholderUrl, realAttendanceUrls, validateConfig } from './config.js';

test('érvényes config alapértékeket kap', () => {
  const { config, errors } = validateConfig({
    messenger_group_url: 'https://www.messenger.com/t/123',
    attendance_urls: ['https://moodle.example.test/mod/attendance/view.php?id=5'],
    active_schedule: { Monday: [{ start: '08:00', end: '10:00' }] },
  });
  assert.deepEqual(errors, []);
  assert.equal(config.max_parallel_codes, 3);
  assert.equal(config.hourly_retry.duration_minutes, 2);
  assert.equal(config.hourly_retry.enabled, true);
});

test('hibás típusok és időpontok érthető hibát adnak', () => {
  const { config, errors } = validateConfig({
    attendance_urls: 'nem tömb',
    active_schedule: { Monday: [{ start: '8', end: '10:00' }] },
    retry_max_attempts: 0,
    timezone: 'Mars/Olympus',
  });
  assert.equal(config, null);
  assert.ok(errors.length >= 4, errors.join('\n'));
});

test('minta linkek nem számítanak valódi tárgynak', () => {
  assert.ok(isPlaceholderUrl('https://moodle.uni-pannon.hu/mod/attendance/view.php?id=111111'));
  assert.ok(isPlaceholderUrl('https://moodle.egyetem.hu/x'));
  assert.ok(!isPlaceholderUrl('https://moodle.uni-pannon.hu/mod/attendance/view.php?id=586640'));
  assert.deepEqual(
    realAttendanceUrls({ attendance_urls: ['https://m/view.php?id=222222', 'https://m/view.php?id=586640'] }),
    ['https://m/view.php?id=586640']
  );
});
