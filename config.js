import fs from 'node:fs';
import { CONFIG_CANDIDATES, resolveConfigPath } from './paths.js';
import { log } from './logger.js';

export const DEFAULTS = Object.freeze({
  keep_alive_minutes: 10,
  retry_if_not_open_seconds: 20,
  retry_max_attempts: 35,
  timezone: 'Europe/Budapest',
  max_parallel_codes: 3,
  rejected_strikes: 3,
  observer_silence_minutes: 60,
  hourly_retry: Object.freeze({ enabled: true, duration_minutes: 2, interval_seconds: 5 }),
});

const TIME_RE = /^\d{1,2}:\d{2}$/;
const PLACEHOLDER_RE = /moodle\.egyetem\.hu|YOUR_|[?&]id=(?:111111|222222|333333)\b/i;

/** True for the sample links shipped in config.example.json. */
export function isPlaceholderUrl(url) {
  return !url || PLACEHOLDER_RE.test(url);
}

/** attendance_urls minus the example placeholders. */
export function realAttendanceUrls(config) {
  return (config?.attendance_urls || []).filter((u) => typeof u === 'string' && !isPlaceholderUrl(u));
}

function checkWindows(label, windows, errors) {
  if (!Array.isArray(windows)) {
    errors.push(`${label}: tömb kell legyen`);
    return;
  }
  windows.forEach((w, i) => {
    if (!w || !TIME_RE.test(w.start || '') || !TIME_RE.test(w.end || '')) {
      errors.push(`${label}[${i}]: "start" és "end" HH:MM formátumú kell legyen`);
    }
  });
}

/**
 * Validates a parsed config.json and fills in defaults.
 * @returns {{ config: object, errors: string[], warnings: string[] }}
 */
export function validateConfig(raw) {
  const errors = [];
  const warnings = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { config: null, errors: ['A config.json gyökere objektum kell legyen'], warnings };
  }

  const num = (key, { min = 0, integer = false } = {}) => {
    if (raw[key] === undefined) return;
    if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key]) || raw[key] < min || (integer && !Number.isInteger(raw[key]))) {
      errors.push(`"${key}" ${integer ? 'egész ' : ''}szám kell legyen (min. ${min})`);
    }
  };
  num('keep_alive_minutes', { min: 1 });
  num('retry_if_not_open_seconds', { min: 1 });
  num('retry_max_attempts', { min: 1, integer: true });
  num('max_parallel_codes', { min: 1, integer: true });
  num('rejected_strikes', { min: 1, integer: true });
  num('observer_silence_minutes', { min: 0 });

  if (raw.attendance_urls !== undefined) {
    if (!Array.isArray(raw.attendance_urls) || raw.attendance_urls.some((u) => typeof u !== 'string')) {
      errors.push('"attendance_urls" szövegek tömbje kell legyen');
    } else if (realAttendanceUrls(raw).length === 0) {
      warnings.push('Az "attendance_urls" csak minta linkeket tartalmaz – írd át a saját tárgyaid linkjeire!');
    }
  } else {
    warnings.push('Hiányzik az "attendance_urls" lista');
  }

  if (raw.active_schedule !== undefined) {
    if (typeof raw.active_schedule !== 'object' || raw.active_schedule === null) {
      errors.push('"active_schedule" objektum kell legyen');
    } else {
      for (const [day, wins] of Object.entries(raw.active_schedule)) checkWindows(`active_schedule.${day}`, wins, errors);
    }
  }
  if (raw.course_schedules !== undefined) {
    if (typeof raw.course_schedules !== 'object' || raw.course_schedules === null) {
      errors.push('"course_schedules" objektum kell legyen');
    } else {
      for (const [key, rule] of Object.entries(raw.course_schedules)) {
        const wins = Array.isArray(rule) ? rule : rule?.windows;
        if (!Array.isArray(wins)) {
          errors.push(`course_schedules."${key}": hiányzik a "windows" tömb`);
          continue;
        }
        wins.forEach((w, i) => {
          if (!w?.day || !TIME_RE.test(w.start || '') || !TIME_RE.test(w.end || '')) {
            errors.push(`course_schedules."${key}".windows[${i}]: "day", "start" és "end" (HH:MM) kötelező`);
          }
        });
      }
    }
  }
  if (raw.timezone !== undefined) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: raw.timezone });
    } catch {
      errors.push(`Ismeretlen "timezone": ${raw.timezone}`);
    }
  }
  if (raw.hourly_retry !== undefined) {
    const h = raw.hourly_retry;
    if (typeof h !== 'object' || h === null || Array.isArray(h)) {
      errors.push('"hourly_retry" objektum kell legyen ({ enabled, duration_minutes, interval_seconds })');
    } else {
      if (h.enabled !== undefined && typeof h.enabled !== 'boolean') errors.push('"hourly_retry.enabled" true/false kell legyen');
      for (const key of ['duration_minutes', 'interval_seconds']) {
        if (h[key] !== undefined && (typeof h[key] !== 'number' || !Number.isFinite(h[key]) || h[key] <= 0)) {
          errors.push(`"hourly_retry.${key}" pozitív szám kell legyen`);
        }
      }
    }
  }
  if (!raw.messenger_group_url || /YOUR_GROUP_THREAD_ID|CSOPORT_THREAD_ID/.test(raw.messenger_group_url)) {
    warnings.push('A "messenger_group_url" még a minta érték – add meg a saját csoportod linkjét!');
  }

  if (errors.length) return { config: null, errors, warnings };

  const config = {
    ...DEFAULTS,
    ...raw,
    hourly_retry: { ...DEFAULTS.hourly_retry, ...(raw.hourly_retry || {}) },
  };
  return { config, errors, warnings };
}

export function loadConfigFile(file = resolveConfigPath()) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    return { config: null, errors: [`${file} nem olvasható / hibás JSON: ${err.message}`], warnings: [] };
  }
  return validateConfig(raw);
}

let current = null;
const listeners = new Set();

/** Loads the config at startup; throws with a readable message on invalid config. */
export function initConfig(file = resolveConfigPath()) {
  const { config, errors, warnings } = loadConfigFile(file);
  warnings.forEach((w) => log.warn(`⚠️ [CONFIG] ${w}`));
  if (!config) {
    throw new Error(`Érvénytelen konfiguráció:\n - ${errors.join('\n - ')}`);
  }
  current = config;
  return config;
}

export function getConfig() {
  if (!current) throw new Error('A konfiguráció még nincs betöltve (initConfig)');
  return current;
}

export function setConfig(next) {
  const { config, errors } = validateConfig(next);
  if (!config) {
    log.warn(`⚠️ [CONFIG] Érvénytelen konfiguráció, nem alkalmazva:\n - ${errors.join('\n - ')}`);
    return false;
  }
  current = config;
  listeners.forEach((fn) => fn(config));
  return true;
}

/**
 * Re-reads the active config whenever any candidate file changes (so a config.json that is created later,
 * e.g. by `sync-ics`, is picked up too). Invalid edits keep the previous working config.
 */
export function watchConfig(onChange, files = CONFIG_CANDIDATES) {
  if (onChange) listeners.add(onChange);
  const reload = () => {
    const { config, errors, warnings } = loadConfigFile(resolveConfigPath());
    if (!config) {
      log.warn(`⚠️ [CONFIG] A config.json módosítása hibás, a korábbi beállítások maradnak:\n - ${errors.join('\n - ')}`);
      return;
    }
    warnings.forEach((w) => log.warn(`⚠️ [CONFIG] ${w}`));
    current = config;
    log.info('🔄 [CONFIG] config.json változás észlelve, beállítások és órarend újratöltve!');
    listeners.forEach((fn) => fn(config));
  };
  for (const file of files) {
    fs.watchFile(file, { interval: 2000 }, (cur, prev) => {
      if (cur.mtimeMs !== prev.mtimeMs) reload();
    });
  }
}
