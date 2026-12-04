import { createRedisAdapter, StampedeShield } from 'flight-shield';

// In-memory mock mimicking node-redis v4/v5 (`isOpen`, `set(k, v, { PX })`)
const backingStore = new Map();
const redisClient = {
  isOpen: true,
  async get(key) {
    return backingStore.get(key) ?? null;
  },
  async set(key, value, options) {
    if (failRedis) {
      throw new Error('ECONNRESET: Redis connection lost');
    }
    backingStore.set(key, value);
    return 'OK';
  },
  async del(key) {
    return backingStore.delete(key) ? 1 : 0;
  },
};

let failRedis = false;

// 2-line Redis + StampedeShield setup
const shield = new StampedeShield(
  createRedisAdapter(redisClient, { prefix: 'prod:' }),
);

// 1. Normal cold miss + telemetry
const res1 = await shield.getOrSetWithMeta(
  'config:pricing',
  async () => ({ plan: 'pro', usd: 29 }),
  {
    ttlMs: 30_000,
    staleTtlMs: 120_000,
    onCacheError: (err, op, key) => console.warn(`Redis ${op} error on ${key}:`, err.message),
  },
);
console.log('1. Cold miss meta:', res1);

// 2. Fresh hit
const res2 = await shield.getOrSetWithMeta('config:pricing', async () => ({ plan: 'pro', usd: 29 }), {
  ttlMs: 30_000,
  staleTtlMs: 120_000,
  beta: 0,
});
console.log('2. Fresh hit meta:', res2);

// 3. Simulate Redis outage during cache write / read -> fail-open fallback keeps API running
failRedis = true;
const res3 = await shield.getOrSetWithMeta(
  'config:other',
  async () => ({ plan: 'starter', usd: 9 }),
  {
    ttlMs: 30_000,
    onCacheError: (err, op, key) => console.warn(`Redis ${op} failed open (${key}):`, err.message),
  },
);
console.log('3. Fail-open meta during Redis outage:', res3);
