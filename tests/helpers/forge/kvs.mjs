/**
 * Fake `@forge/kvs`: get, set (with TTL and keyPolicy FAIL_IF_EXISTS), delete,
 * batchGet and the prefix query the sweep uses. Time comes from Date.now(),
 * so tests that mock the clock also expire TTL keys.
 */
import { forge, clone } from './state.mjs';

export const WhereConditions = {
  beginsWith: (prefix) => ({ beginsWith: prefix }),
};

/** The stored entry, or undefined once its TTL has passed. */
function live(key) {
  const entry = forge.kv.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
    forge.kv.delete(key);
    return undefined;
  }
  return entry;
}

const ttlMs = (ttl) => {
  if (!ttl) return null;
  const unit = { SECONDS: 1000, MINUTES: 60000, HOURS: 3600000, DAYS: 86400000 }[ttl.unit ?? 'SECONDS'];
  return ttl.value * unit;
};

export const kvs = {
  async get(key) {
    return clone(live(key)?.value);
  },

  async set(key, value, options = {}) {
    if (key.includes('/')) throw new Error(`Invalid KVS key ${key}`);
    if (options.keyPolicy === 'FAIL_IF_EXISTS' && live(key)) {
      throw Object.assign(new Error('The key already exists'), { code: 'KEY_ALREADY_EXISTS' });
    }
    const ms = ttlMs(options.ttl);
    forge.kv.set(key, { value: clone(value), expiresAt: ms === null ? null : Date.now() + ms });
    forge.kvWrites.push({ op: 'set', key });
  },

  async delete(key) {
    forge.kv.delete(key);
    forge.kvWrites.push({ op: 'delete', key });
  },

  async batchGet(items) {
    if (items.length > 20) throw new Error('batchGet takes at most 20 keys');
    const successfulKeys = [];
    for (const { key } of items) {
      const entry = live(key);
      if (entry) successfulKeys.push({ key, value: clone(entry.value) });
    }
    return { successfulKeys, failedKeys: [] };
  },

  query() {
    const state = { prefix: '', limit: 50, cursor: 0 };
    const builder = {
      where(field, condition) {
        state.prefix = condition.beginsWith;
        return builder;
      },
      limit(count) {
        state.limit = count;
        return builder;
      },
      cursor(value) {
        state.cursor = Number(value);
        return builder;
      },
      async getMany() {
        const keys = [...forge.kv.keys()].filter((key) => key.startsWith(state.prefix) && live(key)).sort();
        const page = keys.slice(state.cursor, state.cursor + state.limit);
        const next = state.cursor + state.limit;
        return {
          results: page.map((key) => ({ key, value: clone(forge.kv.get(key).value) })),
          nextCursor: next < keys.length ? String(next) : undefined,
        };
      },
    };
    return builder;
  },
};
