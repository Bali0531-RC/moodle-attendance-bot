import assert from 'node:assert/strict';
import test from 'node:test';
import { CodeManager, msUntilNextHour } from './codes.js';
import { Semaphore, TtlSet } from './util.js';

const baseConfig = {
  timezone: 'Europe/Budapest',
  max_parallel_codes: 3,
  retry_max_attempts: 2,
  retry_if_not_open_seconds: 0.01,
  rejected_strikes: 2,
  hourly_retry: { enabled: true, duration_minutes: 2, interval_seconds: 0.01 },
};

const fakePage = () => ({ closed: false, close: async function () { this.closed = true; } });

function makeManager({ attempt, config = {}, now, isActive } = {}) {
  const cfg = { ...baseConfig, ...config };
  const pages = [];
  const notes = [];
  const manager = new CodeManager({
    getConfig: () => cfg,
    openPage: async () => {
      const p = fakePage();
      pages.push(p);
      return p;
    },
    attempt,
    notify: (msg, opts) => notes.push({ msg, ...opts }),
    now,
    isActive,
  });
  return { manager, pages, notes };
}

test('msUntilNextHour: másodperc pontossággal számol időzónában', () => {
  assert.equal(msUntilNextHour(new Date('2026-12-05T10:58:30Z'), 'Europe/Budapest'), 90_000);
  assert.equal(msUntilNextHour(new Date('2026-12-05T11:00:00Z'), 'Europe/Budapest'), 3_600_000);
  // félórás időzóna (India, UTC+5:30): 10:58:30Z = 16:28:30 helyi -> 31.5 perc az egész óráig
  assert.equal(msUntilNextHour(new Date('2026-12-05T10:58:30Z'), 'Asia/Kolkata'), 31.5 * 60_000);
});

test('több kód párhuzamosan fut: az új kód nem vár a régire', async () => {
  const started = [];
  let releaseSlow;
  const slow = new Promise((r) => (releaseSlow = r));
  const attempt = async (page, code) => {
    started.push(code);
    if (code === 'SLOW11') await slow; // az első kód "beragad"
    return { success: code === 'FAST22' };
  };
  const { manager } = makeManager({ attempt });

  const slowJob = manager.submit('SLOW11');
  const fastJob = manager.submit('FAST22');
  await fastJob.promise;

  assert.equal(fastJob.state, 'done', 'a gyors kód a lassú mellett is lefutott');
  assert.equal(slowJob.state, 'running', 'a lassú még fut');
  assert.deepEqual(started.sort(), ['FAST22', 'SLOW11']);

  releaseSlow();
  manager.cancel('SLOW11');
  await slowJob.promise;
});

test('minden job külön fület kap, és azt be is zárja', async () => {
  const { manager, pages } = makeManager({ attempt: async () => ({ success: true }) });
  await Promise.all([manager.submit('AAAAAA').promise, manager.submit('BBBBBB').promise]);
  assert.equal(pages.length, 2);
  assert.ok(pages.every((p) => p.closed));
});

test('max_parallel_codes korlátozza az egyszerre futó fület', async () => {
  let running = 0;
  let peak = 0;
  const attempt = async () => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 20));
    running--;
    return { success: true };
  };
  const { manager } = makeManager({ attempt, config: { max_parallel_codes: 2 } });
  await Promise.all(['A1A1A1', 'B2B2B2', 'C3C3C3', 'D4D4D4'].map((c) => manager.submit(c).promise));
  assert.equal(peak, 2);
});

test('ugyanaz a kód futás közben nem indul el kétszer, sikeres után sem azonnal', async () => {
  let calls = 0;
  const { manager } = makeManager({ attempt: async () => (calls++, { success: true }) });
  const a = manager.submit('ABCDEF');
  const b = manager.submit('ABCDEF');
  assert.equal(a, b);
  await a.promise;
  const c = manager.submit('ABCDEF');
  assert.equal(c, a, 'friss siker után nem próbálja újra');
  assert.equal(calls, 1);
});

test('sikertelen kód később újra beküldhető (nem marad örökre eldobva)', async () => {
  let ok = false;
  const { manager } = makeManager({
    attempt: async () => ({ success: ok }),
    config: { retry_max_attempts: 1, hourly_retry: { enabled: false } },
  });
  const first = manager.submit('ABCDEF');
  await first.promise;
  assert.equal(first.state, 'failed');
  ok = true;
  const second = manager.submit('ABCDEF');
  assert.notEqual(second, first);
  await second.promise;
  assert.equal(second.state, 'done');
});

test('egész órakor (xx:00) újrapróbál, majd rögzít', async () => {
  // virtuális óra: 10:59:59.9 (Budapest = 09:59:59.9Z), az idő a várakozásnál előreugrik
  let clock = new Date('2026-12-05T09:59:59.900Z').getTime();
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(() => ((clock += ms), fn(...rest)), 0);
  try {
    const calls = [];
    const attempt = async (page, code, cfg, { attemptNo }) => {
      calls.push(new Date(clock).toISOString());
      // csak az "egész órás" fázisban nyílik meg a jelenléti űrlap
      return { success: clock >= new Date('2026-12-05T10:00:00.000Z').getTime() };
    };
    const { manager, notes } = makeManager({
      attempt,
      now: () => new Date(clock),
      config: { retry_max_attempts: 1 },
    });
    const job = manager.submit('XYZ123');
    await job.promise;

    assert.equal(job.state, 'done');
    assert.equal(job.result.phase, 'hourly');
    assert.ok(calls.length >= 2, 'érkezéskor + egész órakor is próbált');
    assert.ok(notes.some((n) => n.level === 'success'));
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test('az órás ablak 2 perc után lezárul, és értesít a sikertelenségről', async () => {
  let clock = new Date('2026-12-05T09:59:50.000Z').getTime();
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(() => ((clock += Math.max(ms, 1000)), fn(...rest)), 0);
  try {
    let hourlyAttempts = 0;
    const attempt = async () => {
      if (clock >= new Date('2026-12-05T10:00:00.000Z').getTime()) hourlyAttempts++;
      return { success: false };
    };
    const { manager, notes } = makeManager({ attempt, now: () => new Date(clock), config: { retry_max_attempts: 1 } });
    const job = manager.submit('NEVER1');
    await job.promise;
    assert.equal(job.state, 'failed');
    assert.ok(hourlyAttempts > 0);
    assert.ok(clock <= new Date('2026-12-05T10:03:00.000Z').getTime(), 'a 2 perces ablakon túl nem próbál');
    assert.ok(notes.some((n) => n.level === 'warn'));
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test('óra-ablak: aktív idősávon kívül nincs órás újrapróba', async () => {
  let clock = new Date('2026-12-05T09:59:50.000Z').getTime();
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(() => ((clock += ms), fn(...rest)), 0);
  try {
    let calls = 0;
    const { manager } = makeManager({
      attempt: async () => (calls++, { success: false }),
      now: () => new Date(clock),
      isActive: () => ({ active: false, reason: 'alvó mód' }),
      config: { retry_max_attempts: 1 },
    });
    const job = manager.submit('SLEEP1');
    await job.promise;
    assert.equal(calls, 1, 'csak az érkezéskori próba futott');
    assert.equal(job.result.reason, 'outside-active-schedule');
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test('ismételten elutasított kód feladja a kört (de nem végtelen spam)', async () => {
  let calls = 0;
  const { manager } = makeManager({
    attempt: async () => (calls++, { success: false, allRejected: true }),
    config: { retry_max_attempts: 10, hourly_retry: { enabled: false } },
  });
  const job = manager.submit('WRONG1');
  await job.promise;
  assert.equal(calls, 2, 'rejected_strikes=2 után megáll');
  assert.equal(job.result.reason, 'rejected');
});

test('cancel megszakítja a várakozó (órás) jobot', async () => {
  const { manager } = makeManager({ attempt: async () => ({ success: false }), config: { retry_max_attempts: 1 } });
  const job = manager.submit('CANCEL');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(job.state, 'waiting-hour');
  manager.cancel('CANCEL');
  await job.promise;
  assert.equal(job.state, 'cancelled');
});

test('TtlSet: lejár és korlátos; Semaphore: sorba állít', async () => {
  let t = 0;
  const set = new TtlSet(100, 3, () => t);
  set.add('a');
  assert.ok(set.has('a'));
  t = 101;
  assert.ok(!set.has('a'), 'lejárt');
  ['1', '2', '3', '4'].forEach((k) => set.add(k));
  assert.equal(set.size, 3);

  const sem = new Semaphore(1);
  await sem.acquire();
  let got = false;
  const waiting = sem.acquire().then(() => (got = true));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(got, false);
  sem.release();
  await waiting;
  assert.equal(got, true);
});

test('az egész órás ablak a kód ÉRKEZÉSÉHEZ igazodik (10:59:50 -> 11:00 ablak akkor is, ha az első kör 11:00:05-ig tart)', async () => {
  // Budapest téli idő = UTC+1 -> érkezés 10:59:50 helyi = 09:59:50Z, az ablak 10:00:00Z-10:02:00Z
  let clock = new Date('2026-12-05T09:59:50.000Z').getTime();
  const receivedAt = new Date(clock);
  const hourlyCalls = [];
  const attempt = async () => {
    if (clock < new Date('2026-12-05T10:00:00.000Z').getTime()) {
      clock = new Date('2026-12-05T10:00:05.000Z').getTime(); // az első kör átnyúlik az óra elejére
      return { success: false };
    }
    hourlyCalls.push(new Date(clock).toISOString());
    return { success: true };
  };
  const { manager } = makeManager({ attempt, now: () => new Date(clock), config: { retry_max_attempts: 1 } });
  const job = manager.submit('LATE11');
  assert.deepEqual(job.receivedAt, receivedAt);
  await job.promise;
  assert.equal(job.state, 'done', 'a 11:00-s ablak még nyitva volt, nem csúszott 12:00-ra');
  assert.equal(job.result.phase, 'hourly');
  assert.equal(hourlyCalls.length, 1);
});

test('az órás ablak teljesen lezárult -> nincs újrapróba', async () => {
  let clock = new Date('2026-12-05T09:59:50.000Z').getTime();
  const attempt = async () => {
    clock = new Date('2026-12-05T10:05:00.000Z').getTime(); // az első kör az ablak után ér véget
    return { success: false };
  };
  const { manager } = makeManager({ attempt, now: () => new Date(clock), config: { retry_max_attempts: 1 } });
  const job = manager.submit('GONE11');
  await job.promise;
  assert.equal(job.state, 'failed');
});

test('a párhuzamossági limit újratöltéskor is egyetlen közös korlát marad', async () => {
  const cfg = { ...baseConfig, max_parallel_codes: 2 };
  let running = 0;
  let peak = 0;
  const manager = new CodeManager({
    getConfig: () => cfg,
    openPage: async () => fakePage(),
    attempt: async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 30));
      running--;
      return { success: true };
    },
  });
  const jobs = ['A1A1A1', 'B2B2B2'].map((c) => manager.submit(c));
  await new Promise((r) => setTimeout(r, 5));
  cfg.max_parallel_codes = 1; // a limit csökken, miközben 2 job tart
  const later = ['C3C3C3', 'D4D4D4'].map((c) => manager.submit(c));
  await Promise.all([...jobs, ...later].map((j) => j.promise));
  assert.equal(peak, 2, 'a már futó 2 befejezi, az újak a csökkentett limit szerint várnak');
  assert.equal(manager.semaphore.used, 0);
});
