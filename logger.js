import fs from 'node:fs';
import path from 'node:path';
import { LOG_FILE } from './paths.js';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const threshold = LEVELS[(process.env.LOG_LEVEL || 'info').toLowerCase()] ?? LEVELS.info;

function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

function rotateIfNeeded() {
  try {
    if (fs.statSync(LOG_FILE).size > MAX_LOG_BYTES) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
  } catch {
    /* file does not exist yet */
  }
}

let writes = 0;
function toFile(line) {
  if (!LOG_FILE) return;
  try {
    if (writes++ % 200 === 0) {
      fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
      rotateIfNeeded();
    }
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch {
    /* logging must never crash the bot */
  }
}

function emit(level, sink, args) {
  if (LEVELS[level] < threshold) return;
  const text = args
    .map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.stack || a.message : JSON.stringify(a)))
    .join(' ');
  const line = `${stamp()} ${text}`;
  sink(line);
  toFile(line);
}

export const log = {
  debug: (...a) => emit('debug', console.log, a),
  info: (...a) => emit('info', console.log, a),
  warn: (...a) => emit('warn', console.warn, a),
  error: (...a) => emit('error', console.error, a),
};
