import { log } from './logger.js';
import { Semaphore, sleep } from './util.js';

/**
 * Milliseconds from `date` until the next full hour (xx:00:00.000) in `timeZone`.
 * Always strictly positive (at exactly xx:00:00.000 it returns a full hour).
 */
export function msUntilNextHour(date = new Date(), timeZone = 'Europe/Budapest') {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, minute: '2-digit', second: '2-digit', hour12: false }).formatToParts(date);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value || 0);
  const second = Number(parts.find((p) => p.type === 'second')?.value || 0);
  const elapsedMs = (minute * 60 + second) * 1000 + date.getMilliseconds();
  return 3600_000 - elapsedMs;
}

const SUCCESS_REMEMBER_MS = 10 * 60 * 1000;

/**
 * Runs every received attendance code as its own concurrent job (own browser tab):
 *
 *   1. Phase "received": try immediately and keep retrying (pre-class buffer) – like before.
 *   2. Phase "hourly":   if not recorded yet, try again at the next full hour (xx:00)
 *                        and keep trying for `hourly_retry.duration_minutes` (default 2) extra minutes.
 *
 * Several codes run in parallel (bounded by `max_parallel_codes`); a new code never waits for an old one.
 */
export class CodeManager {
  /**
   * @param {object} deps
   * @param {() => object} deps.getConfig
   * @param {() => Promise<{close: () => Promise<void>}>} deps.openPage  opens a dedicated tab for a job
   * @param {(page, code, config, opts) => Promise<object>} deps.attempt  one pass over all courses
   * @param {() => {active: boolean, reason?: string}} [deps.isActive]  active_schedule check
   * @param {(msg: string, opts?: object) => any} [deps.notify]
   * @param {() => Date} [deps.now]
   */
  constructor({ getConfig, openPage, attempt, isActive = () => ({ active: true }), notify = () => {}, now = () => new Date() }) {
    this.getConfig = getConfig;
    this.openPage = openPage;
    this.attempt = attempt;
    this.isActive = isActive;
    this.notify = notify;
    this.now = now;
    /** @type {Map<string, object>} */
    this.jobs = new Map();
    this.semaphore = new Semaphore(getConfig().max_parallel_codes || 3);
  }

  #sem() {
    // One limiter for the whole run: config reloads resize it, they never create a second one.
    this.semaphore.setLimit(this.getConfig().max_parallel_codes || 3);
    return this.semaphore;
  }

  /** Jobs that are still doing / waiting for something. */
  get activeJobs() {
    return [...this.jobs.values()].filter((j) => !['done', 'failed', 'cancelled'].includes(j.state));
  }

  /**
   * Starts a job for `code` unless an identical one is already running (or just succeeded).
   * Returns the job; `job.promise` settles when the job has fully finished.
   */
  submit(code, { source = 'chat' } = {}) {
    const existing = this.jobs.get(code);
    if (existing) {
      const running = !['done', 'failed', 'cancelled'].includes(existing.state);
      const recentlySucceeded = existing.state === 'done' && this.now() - existing.finishedAt < SUCCESS_REMEMBER_MS;
      if (running || recentlySucceeded) {
        log.info(`⏭️ [KÓD DEDUPE] "${code}" már ${running ? 'feldolgozás alatt van' : 'sikeresen rögzítve lett'} (${existing.state}).`);
        return existing;
      }
    }

    const controller = new AbortController();
    const job = {
      code,
      source,
      state: 'queued',
      receivedAt: this.now(),
      finishedAt: null,
      controller,
      timer: null,
      result: null,
    };
    this.jobs.set(code, job);
    this.#prune();
    job.promise = this.#run(job).catch((err) => {
      log.error(`[KÓD JOB HIBA] "${code}": ${err.stack || err.message}`);
      this.#finish(job, 'failed', { reason: 'exception' });
    });
    return job;
  }

  cancel(code) {
    const job = this.jobs.get(code);
    if (!job) return false;
    this.#finish(job, 'cancelled', { reason: 'cancelled' });
    return true;
  }

  async cancelAll() {
    const running = this.activeJobs;
    for (const job of running) this.#finish(job, 'cancelled', { reason: 'shutdown' });
    await Promise.allSettled(running.map((j) => j.promise));
  }

  describe() {
    return [...this.jobs.values()].map((j) => ({
      code: j.code,
      state: j.state,
      receivedAt: j.receivedAt.toISOString(),
      nextHourAt: j.hourlyAt?.toISOString() || null,
      result: j.result?.reason || (j.result?.success ? 'success' : null),
    }));
  }

  #prune() {
    const finished = [...this.jobs.values()].filter((j) => j.finishedAt);
    if (finished.length > 50) {
      finished.sort((a, b) => a.finishedAt - b.finishedAt);
      for (const j of finished.slice(0, finished.length - 50)) this.jobs.delete(j.code);
    }
  }

  #finish(job, state, result) {
    if (['done', 'failed', 'cancelled'].includes(job.state)) return;
    job.state = state;
    job.result = result;
    job.finishedAt = this.now();
    clearTimeout(job.timer);
    job.controller.abort();
  }

  async #run(job) {
    const config = this.getConfig();

    // ---- Phase 1: try right away (and keep retrying until the form opens) --------------------
    job.state = 'running';
    const first = await this.#loop(job, {
      label: 'ÉRKEZÉSKOR',
      maxAttempts: config.retry_max_attempts,
      intervalMs: config.retry_if_not_open_seconds * 1000,
      deadline: Infinity,
    });
    if (first.success) return this.#succeed(job, first, 'received');
    if (job.controller.signal.aborted) return;

    // ---- Phase 2: next full hour (xx:00) + extra minutes --------------------------------------
    const hourly = config.hourly_retry || {};
    if (!hourly.enabled) return this.#finish(job, 'failed', { reason: first.reason || 'not-recorded' });

    // The target is anchored to when the code was RECEIVED: a code that arrived at 10:59:50 must still get
    // its 11:00 window even if the immediate phase only ended at 11:00:05.
    const durationMs = (hourly.duration_minutes ?? 2) * 60_000;
    const targetMs = job.receivedAt.getTime() + msUntilNextHour(job.receivedAt, config.timezone);
    const windowEndMs = targetMs + durationMs;
    job.hourlyAt = new Date(targetMs);
    if (this.now().getTime() >= windowEndMs) {
      log.warn(`❌ [KÓD LEJÁRT] "${job.code}": az órás ablak (${job.hourlyAt.toISOString()} + ${hourly.duration_minutes} perc) már lezárult.`);
      return this.#finish(job, 'failed', { reason: first.reason || 'not-recorded' });
    }

    job.state = 'waiting-hour';
    const waitMs = Math.max(0, targetMs - this.now().getTime());
    log.info(
      `🕛 [KÓD ÜTEMEZVE] "${job.code}" nem lett rögzítve (${first.reason || 'nem nyílt meg'}) – újrapróbálás a következő egész órakor ` +
        `(${job.hourlyAt.toLocaleTimeString('hu-HU', { hour: '2-digit', minute: '2-digit', timeZone: config.timezone })}) + ${hourly.duration_minutes} perc ráadás.`
    );
    if (waitMs > 0) {
      await new Promise((resolve) => {
        job.timer = setTimeout(resolve, waitMs);
        job.controller.signal.addEventListener('abort', resolve, { once: true });
      });
    }
    if (job.controller.signal.aborted) return;

    const liveConfig = this.getConfig();
    const schedule = this.isActive(liveConfig);
    if (!schedule.active) {
      log.info(`⏸️ [ÓRÁS ÚJRAPRÓBA KIHAGYVA] "${job.code}": ${schedule.reason}`);
      return this.#finish(job, 'failed', { reason: 'outside-active-schedule' });
    }

    job.state = 'hourly';
    const remainingMs = Math.max(0, windowEndMs - this.now().getTime());
    log.info(`🕛 [ÓRÁS ÚJRAPRÓBA] "${job.code}" tesztelése még ${Math.ceil(remainingMs / 1000)} mp-ig...`);
    const second = await this.#loop(job, {
      label: 'EGÉSZ ÓRAKOR',
      maxAttempts: Infinity,
      intervalMs: (liveConfig.hourly_retry?.interval_seconds ?? 5) * 1000,
      deadline: windowEndMs,
    });
    if (second.success) return this.#succeed(job, second, 'hourly');
    this.#finish(job, 'failed', { reason: second.reason || 'not-recorded' });
    log.warn(`❌ [KÓD LEJÁRT] "${job.code}" sem érkezéskor, sem egész órakor nem rögzült.`);
    this.notify(`A(z) "${job.code}" kód nem rögzített jelenlétet (érkezéskor + órás újrapróba után sem).`, {
      level: 'warn',
    });
  }

  #succeed(job, result, phase) {
    this.#finish(job, 'done', { success: true, phase });
    this.notify(`Jelenlét rögzítve a(z) "${job.code}" kóddal${phase === 'hourly' ? ' (egész órás újrapróbánál)' : ''}.`, {
      level: 'success',
    });
  }

  /**
   * Retry loop for one phase on a dedicated tab.
   * Ends on success, abort, deadline, attempts exhausted, no eligible course, or the code being rejected repeatedly.
   */
  async #loop(job, { label, maxAttempts, intervalMs, deadline }) {
    const { signal } = job.controller;
    const sem = this.#sem();
    if (!(await sem.acquire(signal))) return { success: false, reason: 'cancelled' };

    let page = null;
    try {
      page = await this.openPage();
      let strikes = 0;
      for (let attemptNo = 1; attemptNo <= maxAttempts; attemptNo++) {
        if (signal.aborted) return { success: false, reason: 'cancelled' };
        if (this.now().getTime() > deadline) return { success: false, reason: 'window-over' };

        const config = this.getConfig();
        log.info(`🔍 [KÓD KERESÉS ${label} #${attemptNo}${Number.isFinite(maxAttempts) ? `/${maxAttempts}` : ''}] "${job.code}"`);
        const res = await this.attempt(page, job.code, config, { signal, attemptNo });

        if (res.success) return { success: true, ...res };
        if (res.fatal) return { success: false, reason: res.reason || 'fatal' };
        if (res.noEligible) return { success: false, reason: 'no-eligible-course' };

        if (res.allRejected) {
          strikes++;
          if (strikes >= (config.rejected_strikes || 3)) {
            log.warn(`🛑 [KÓD ELUTASÍTVA] "${job.code}" – a Moodle ${strikes}× helytelennek jelezte, nem próbálom tovább ebben a körben.`);
            return { success: false, reason: 'rejected' };
          }
        } else {
          strikes = 0;
        }

        if (attemptNo < maxAttempts) {
          await sleep(intervalMs, signal);
        }
      }
      return { success: false, reason: 'attempts-exhausted' };
    } finally {
      try {
        await page?.close();
      } catch {
        /* tab already gone */
      }
      sem.release();
    }
  }
}
