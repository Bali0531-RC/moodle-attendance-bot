import fs from 'node:fs';
import path from 'node:path';

/** Resolves after `ms`, or early when `signal` aborts. Never rejects. */
export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Minimal promise-chain mutex. */
export class Mutex {
  #tail = Promise.resolve();
  async run(fn) {
    const prev = this.#tail;
    let release;
    this.#tail = new Promise((r) => (release = r));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/** Counting semaphore with abort support and a limit that can change at runtime (config reloads). */
export class Semaphore {
  #limit;
  #used = 0;
  #waiters = [];
  constructor(limit) {
    this.#limit = Math.max(1, limit | 0);
  }
  get limit() {
    return this.#limit;
  }
  get used() {
    return this.#used;
  }
  /** Lowering the limit never evicts running holders; it only blocks new leases until usage drops below it. */
  setLimit(limit) {
    this.#limit = Math.max(1, limit | 0);
    this.#drain();
  }
  async acquire(signal) {
    if (this.#used < this.#limit && this.#waiters.length === 0) {
      this.#used++;
      return true;
    }
    return new Promise((resolve) => {
      const waiter = () => {
        signal?.removeEventListener('abort', onAbort);
        this.#used++;
        resolve(true);
      };
      const onAbort = () => {
        const i = this.#waiters.indexOf(waiter);
        if (i >= 0) this.#waiters.splice(i, 1);
        resolve(false);
      };
      this.#waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
  release() {
    this.#used = Math.max(0, this.#used - 1);
    this.#drain();
  }
  #drain() {
    while (this.#used < this.#limit && this.#waiters.length > 0) this.#waiters.shift()();
  }
}

/** Set whose entries expire after `ttlMs` and which never grows past `max` entries. */
export class TtlSet {
  #map = new Map();
  constructor(ttlMs, max = 500, now = () => Date.now()) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.now = now;
  }
  has(key) {
    const at = this.#map.get(key);
    if (at === undefined) return false;
    if (this.now() - at > this.ttlMs) {
      this.#map.delete(key);
      return false;
    }
    return true;
  }
  add(key) {
    this.#map.delete(key);
    this.#map.set(key, this.now());
    while (this.#map.size > this.max) this.#map.delete(this.#map.keys().next().value);
  }
  delete(key) {
    this.#map.delete(key);
  }
  get size() {
    return this.#map.size;
  }
}

/** Atomic write with owner-only permissions – for tokens, cookies and private keys. */
export function writeSecretFileSync(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
  restrictPermissions(file);
}

export function restrictPermissions(file) {
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* not supported on this platform / filesystem */
  }
}
