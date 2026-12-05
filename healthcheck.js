// Docker HEALTHCHECK: the bot touches .heartbeat every 30 s; fail if it is stale (>3 min) or missing.
import fs from 'node:fs';
import { HEARTBEAT_FILE } from './paths.js';

try {
  const age = Date.now() - Number(fs.readFileSync(HEARTBEAT_FILE, 'utf-8'));
  process.exit(age < 3 * 60_000 ? 0 : 1);
} catch {
  process.exit(1);
}
