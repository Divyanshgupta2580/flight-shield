import { MemoryCacheAdapter, StampedeShield } from 'flight-shield';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const shield = new StampedeShield(new MemoryCacheAdapter(1_000));
const pendingBackground = [];

let dbVersion = 1;
let dbReads = 0;

async function fetchProduct(id) {
  dbReads += 1;
  await delay(15);
  return id === 'missing' ? null : { id, price: dbVersion === 1 ? 49 : 39, version: dbVersion };
}

const loadProduct = (id) =>
  shield.getOrSet(`product:${id}`, () => fetchProduct(id), {
    ttlMs: (val) => (val === null ? 2_000 : 30_000),
    staleTtlMs: 60_000,
    shouldCache: (val) => val !== null,
    waitUntil: (promise) => pendingBackground.push(promise),
    onBackgroundError: (err, key) => console.error(`Background refresh failed for ${key}:`, err),
  });

// 1. Concurrent cold misses coalesce to 1 DB read
const initial = await Promise.all(Array.from({ length: 20 }, () => loadProduct('sku-1')));
console.log('1. Cold burst (20 callers):', { dbReads, firstResult: initial[0] });

// 2. Cache-penetration guard: null miss is not cached
const missingResult = await loadProduct('missing');
console.log('2. Missing item skipped cache:', { missingResult, cacheSize: shield.cache.size });

// 3. Simulate DB update + stampede-safe softPurge
dbVersion = 2;
await shield.softPurge('product:sku-1');

// Next 20 callers immediately receive stale v1 without blocking, while 1 background refresh updates to v2
const staleBurst = await Promise.all(Array.from({ length: 20 }, () => loadProduct('sku-1')));
console.log('3. Post-softPurge burst served immediately:', {
  servedVersion: staleBurst[0].version,
  backgroundTasksScheduled: pendingBackground.length,
});

await Promise.all(pendingBackground);
const afterRefresh = await loadProduct('sku-1');
console.log('4. After background SWR refresh:', { afterRefresh, totalDbReads: dbReads });
