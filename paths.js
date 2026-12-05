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

/**
 * Where config is read from RIGHT NOW: the user's own config.json (DATA_DIR / CONFIG_PATH) once it exists,
 * otherwise the legacy project-folder config.json, otherwise config.example.json (read-only fallback).
 * Evaluated on every call, so a config.json created later (e.g. by `sync-ics`) takes over immediately.
 */
export function resolveConfigPath() {
  return CONFIG_CANDIDATES.find((p) => fs.existsSync(p)) || CONFIG_WRITE_PATH;
}

/** Every file that can become the active config (watched for changes), highest priority first. */
export const CONFIG_CANDIDATES = [
  CONFIG_WRITE_PATH,
  path.join(APP_DIR, 'config.json'),
  path.join(APP_DIR, 'config.example.json'),
];

export const CONFIG_PATH = resolveConfigPath();

export const USER_DATA_DIR = path.join(DATA_DIR, '.browser-profile');
export const AUTH_STATE_PATH = path.join(DATA_DIR, 'auth.json');
export const PASSKEYS_FILE = path.join(DATA_DIR, '.passkeys.json');
export const COPILOT_TOKEN_FILE = path.join(DATA_DIR, '.copilot-token.json');
export const ICS_CACHE_PATH = path.join(DATA_DIR, '.neptun-calendar.ics');
export const HEARTBEAT_FILE = path.join(DATA_DIR, '.heartbeat');
export const LOG_FILE = process.env.LOG_FILE === '' ? null : process.env.LOG_FILE || null;
