import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

// Load .env before anything reads process.env (DATA_DIR, LOG_FILE, ...)
dotenv.config({ quiet: true });

export const APP_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * DATA_DIR holds every piece of mutable / secret state (config, browser profile, sessions, tokens).
 * Defaults to the project folder so existing installs keep working; Docker sets DATA_DIR=/data.
 */
export const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : APP_DIR;

/** Where config.json is written (sync-ics) – always the user's own file, never the example. */
export const CONFIG_WRITE_PATH = process.env.CONFIG_PATH
  ? path.resolve(process.env.CONFIG_PATH)
  : path.join(DATA_DIR, 'config.json');

/** Where config is read from: the user's config.json, otherwise config.example.json. */
export const CONFIG_PATH = (() => {
  const candidates = [CONFIG_WRITE_PATH, path.join(APP_DIR, 'config.json'), path.join(APP_DIR, 'config.example.json')];
  return candidates.find((p) => fs.existsSync(p)) || CONFIG_WRITE_PATH;
})();

export const USER_DATA_DIR = path.join(DATA_DIR, '.browser-profile');
export const AUTH_STATE_PATH = path.join(DATA_DIR, 'auth.json');
export const PASSKEYS_FILE = path.join(DATA_DIR, '.passkeys.json');
export const COPILOT_TOKEN_FILE = path.join(DATA_DIR, '.copilot-token.json');
export const ICS_CACHE_PATH = path.join(DATA_DIR, '.neptun-calendar.ics');
export const HEARTBEAT_FILE = path.join(DATA_DIR, '.heartbeat');
export const LOG_FILE = process.env.LOG_FILE === '' ? null : process.env.LOG_FILE || null;
