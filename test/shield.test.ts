import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MemoryCacheAdapter,
  SingleFlight,
  StampedeShield,
} from '../src/index.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function flushAsyncWork(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('StampedeShield', () => {
  it('coalesces 50 cold cache misses into one loader call', async () => {
    const cache = new MemoryCacheAdapter<{ value: string }>();
    const shield = new StampedeShield(cache, new SingleFlight());
    let loaderCalls = 0;

    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        shield.getOrSet(
          'cold-key',
          async () => {
            loaderCalls += 1;
            await delay(10);
            return { value: 'ready' };
          },
          { ttlMs: 1_000, staleTtlMs: 1_000 },
        ),
      ),
    );

    expect(loaderCalls).toBe(1);
    expect(results).toHaveLength(50);
    expect(results.every((result) => result.value === 'ready')).toBe(true);
    expect(cache.size).toBe(1);
  });

  it('refreshes early with XFetch once while readers receive the cached value immediately', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache, new SingleFlight());
    let loaderCalls = 0;
    let releaseRefresh!: (value: string) => void;
    const refresh = new Promise<string>((resolve) => {
      releaseRefresh = resolve;
    });

    const loader = async (): Promise<string> => {
      loaderCalls += 1;
      if (loaderCalls === 1) {
        return 'cached';
      }
      return refresh;
    };

    await shield.getOrSet('xfetch-key', loader, {
      ttlMs: 1_000,
      staleTtlMs: 1_000,
    });

    const envelope = cache.get('xfetch-key');
    expect(envelope).toBeDefined();
    const now = vi.spyOn(Date, 'now').mockReturnValue(envelope!.expiry - 1);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const startedAt = performance.now();

    const readers = await Promise.all(
      Array.from({ length: 20 }, () =>
        shield.getOrSet('xfetch-key', loader, {
          ttlMs: 1_000,
          staleTtlMs: 1_000,
        }),
      ),
    );

    const elapsedMs = performance.now() - startedAt;
    expect(elapsedMs).toBeLessThan(10);
    expect(readers).toEqual(Array.from({ length: 20 }, () => 'cached'));

    await flushAsyncWork();
    expect(loaderCalls).toBe(2);

    releaseRefresh('refreshed');
    await flushAsyncWork();
    expect(cache.get('xfetch-key')?.value).toBe('refreshed');
    expect(loaderCalls).toBe(2);

    now.mockRestore();
    random.mockRestore();
  });

  it('serves stale data when background refresh fails and reports the error', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache, new SingleFlight());
    let loaderCalls = 0;
    const failure = new Error('upstream unavailable');
    const onBackgroundError = vi.fn();

    await shield.getOrSet(
      'stale-key',
      async () => {
        loaderCalls += 1;
        return 'stale-value';
      },
      { ttlMs: 100, staleTtlMs: 1_000 },
    );

    const envelope = cache.get('stale-key');
    expect(envelope).toBeDefined();
    const now = vi.spyOn(Date, 'now').mockReturnValue(envelope!.expiry + 1);

    await expect(
      shield.getOrSet(
        'stale-key',
        async () => {
          loaderCalls += 1;
          throw failure;
        },
        {
          ttlMs: 100,
          staleTtlMs: 1_000,
          onBackgroundError,
        },
      ),
    ).resolves.toBe('stale-value');

    await flushAsyncWork();
    expect(loaderCalls).toBe(2);
    expect(onBackgroundError).toHaveBeenCalledWith(failure, 'stale-key');
    expect(cache.get('stale-key')?.value).toBe('stale-value');

    now.mockRestore();
  });

  it('evicts the least recently used memory entry at the bound', () => {
    const cache = new MemoryCacheAdapter<string>(2);
    const envelope = (value: string): { value: string; deltaMs: number; expiry: number; staleExpiry: number } => ({
      value,
      deltaMs: 1,
      expiry: Date.now() + 1_000,
      staleExpiry: Date.now() + 2_000,
    });

    cache.set('first', envelope('first'), 1_000);
    cache.set('second', envelope('second'), 1_000);
    expect(cache.get('first')?.value).toBe('first');
    cache.set('third', envelope('third'), 1_000);

    expect(cache.get('first')?.value).toBe('first');
    expect(cache.get('second')).toBeUndefined();
    expect(cache.get('third')?.value).toBe('third');
  });

  // =========================================================================
  // Bug 2.1 — Background Refresh Stampede Prevention
  // =========================================================================

  it('Bug 2.1: 100 stale reads trigger exactly 1 background loader, not 100', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const sf = new SingleFlight();
    const shield = new StampedeShield(cache, sf);
    let loaderCalls = 0;

    // Prime the cache
    await shield.getOrSet(
      'stampede-key',
      async () => {
        loaderCalls += 1;
        return 'initial';
      },
      { ttlMs: 100, staleTtlMs: 5_000 },
    );
    expect(loaderCalls).toBe(1);

    // Move time past soft expiry into stale window
    const envelope = cache.get('stampede-key');
    expect(envelope).toBeDefined();
    const mockNow = vi.spyOn(Date, 'now').mockReturnValue(envelope!.expiry + 1);

    let resolveRefresh!: (v: string) => void;
    const refreshPromise = new Promise<string>((r) => { resolveRefresh = r; });

    const staleLoader = async (): Promise<string> => {
      loaderCalls += 1;
      return refreshPromise;
    };

    // Fire 100 stale reads concurrently
    const results = await Promise.all(
      Array.from({ length: 100 }, () =>
        shield.getOrSet('stampede-key', staleLoader, {
          ttlMs: 100,
          staleTtlMs: 5_000,
        }),
      ),
    );

    // All 100 readers get the stale value immediately
    expect(results.every((r) => r === 'initial')).toBe(true);

    // Only 1 background refresh was started (not 100)
    await flushAsyncWork();
    expect(loaderCalls).toBe(2); // 1 initial + 1 background

    resolveRefresh('refreshed');
    await flushAsyncWork();

    mockNow.mockRestore();
  });

  it('Bug 2.1: foreground cold miss coalesces with running background refresh', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const sf = new SingleFlight();
    const shield = new StampedeShield(cache, sf);
    let loaderCalls = 0;

    // Prime the cache
    await shield.getOrSet(
      'coalesce-key',
      async () => {
        loaderCalls += 1;
        return 'v1';
      },
      { ttlMs: 50, staleTtlMs: 100 },
    );
    expect(loaderCalls).toBe(1);

    // Wait for the entry to become fully expired (past both stale and hard TTL)
    await delay(200);

    // Now the background refresh and foreground cold-miss share SingleFlight key
    // so there should still be only 1 loader call
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        shield.getOrSet(
          'coalesce-key',
          async () => {
            loaderCalls += 1;
            await delay(20);
            return 'v2';
          },
          { ttlMs: 50, staleTtlMs: 100 },
        ),
      ),
    );

    expect(loaderCalls).toBe(2); // 1 initial + 1 foreground cold miss (coalesced)
    expect(results.every((r) => r === 'v2')).toBe(true);
  });

  // =========================================================================
  // Bug 2.2 — XFetch NaN Traps
  // =========================================================================

  it('Bug 2.2: Math.random()===0 does not produce NaN in XFetch', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache, new SingleFlight());

    await shield.getOrSet('nan-key', async () => 'v1', {
      ttlMs: 10_000,
      staleTtlMs: 10_000,
      beta: 1,
    });

    const envelope = cache.get('nan-key');
    expect(envelope).toBeDefined();

    // Mock Math.random to return exactly 0 — the NaN trigger
    vi.spyOn(Math, 'random').mockReturnValue(0);
    // Time still within soft expiry
    vi.spyOn(Date, 'now').mockReturnValue(envelope!.expiry - 1);

    // This should NOT throw or return NaN — should return cached value
    const result = await shield.getOrSet('nan-key', async () => 'v2', {
      ttlMs: 10_000,
      staleTtlMs: 10_000,
      beta: 1,
    });

    expect(result).toBe('v1');
  });

  it('Bug 2.2: sub-millisecond loader deltaMs is clamped to >= 1', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache, new SingleFlight());

    // A near-instant loader that completes in < 1ms
    await shield.getOrSet('fast-key', async () => 'instant', {
      ttlMs: 10_000,
      staleTtlMs: 10_000,
      beta: 1,
    });

    const envelope = cache.get('fast-key');
    expect(envelope).toBeDefined();
    // deltaMs must be at least 1 (clamped)
    expect(envelope!.deltaMs).toBeGreaterThanOrEqual(1);
  });

  it('Bug 2.2: XFetch with beta=0 never triggers early refresh', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache, new SingleFlight());
    let loaderCalls = 0;

    await shield.getOrSet(
      'beta0-key',
      async () => {
        loaderCalls += 1;
        return 'v1';
      },
      { ttlMs: 10_000, staleTtlMs: 10_000, beta: 0 },
    );

    const envelope = cache.get('beta0-key');
    vi.spyOn(Date, 'now').mockReturnValue(envelope!.expiry - 1);
    vi.spyOn(Math, 'random').mockReturnValue(Number.EPSILON);

    // With beta=0, the XFetch jitter term becomes 0, so no early refresh
    await shield.getOrSet(
      'beta0-key',
      async () => {
        loaderCalls += 1;
        return 'v2';
      },
      { ttlMs: 10_000, staleTtlMs: 10_000, beta: 0 },
    );

    expect(loaderCalls).toBe(1);
  });

  // =========================================================================
  // Bug 2.3 — Redis Hard-TTL (pxMs = ttlMs + staleTtlMs)
  // =========================================================================

  it('Bug 2.3: cache.set() receives pxMs = ttlMs + staleTtlMs', async () => {
    const mockCache = {
      get: vi.fn().mockResolvedValue(undefined),
      set: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    };

    const shield = new StampedeShield(mockCache, new SingleFlight());

    await shield.getOrSet('redis-key', async () => 'value', {
      ttlMs: 30_000,
      staleTtlMs: 120_000,
    });

    // pxMs (3rd arg) must be 30_000 + 120_000 = 150_000
    expect(mockCache.set).toHaveBeenCalledOnce();
    const [, , pxMs] = mockCache.set.mock.calls[0];
    expect(pxMs).toBe(150_000);
  });

  it('Bug 2.3: ShieldEnvelope stores all 4 fields (value, deltaMs, expiry, staleExpiry)', async () => {
    const mockCache = {
      get: vi.fn().mockResolvedValue(undefined),
      set: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    };

    const shield = new StampedeShield(mockCache, new SingleFlight());

    await shield.getOrSet('fields-key', async () => ({ data: 42 }), {
      ttlMs: 30_000,
      staleTtlMs: 120_000,
    });

    const [, envelope] = mockCache.set.mock.calls[0];
    expect(envelope).toHaveProperty('value');
    expect(envelope).toHaveProperty('deltaMs');
    expect(envelope).toHaveProperty('expiry');
    expect(envelope).toHaveProperty('staleExpiry');
    expect(envelope.value).toEqual({ data: 42 });
    expect(envelope.deltaMs).toBeGreaterThanOrEqual(1);
    expect(envelope.staleExpiry).toBe(envelope.expiry + 120_000);
  });

  // =========================================================================
  // Bug 2.4 — Unhandled Rejections & MemoryCacheAdapter
  // =========================================================================

  it('Bug 2.4: no unhandled rejection when onBackgroundError is omitted', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache, new SingleFlight());

    // Track unhandled rejections
    const unhandled: unknown[] = [];
    const handler = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', handler);

    // Prime cache
    await shield.getOrSet('no-handler-key', async () => 'v1', {
      ttlMs: 100,
      staleTtlMs: 5_000,
    });

    const envelope = cache.get('no-handler-key');
    vi.spyOn(Date, 'now').mockReturnValue(envelope!.expiry + 1);

    // Stale read with a failing loader, NO onBackgroundError
    const result = await shield.getOrSet(
      'no-handler-key',
      async () => { throw new Error('bg fail'); },
      { ttlMs: 100, staleTtlMs: 5_000 },
    );

    expect(result).toBe('v1');
    await flushAsyncWork();
    await delay(50);

    // No unhandled rejection should have fired
    expect(unhandled).toHaveLength(0);

    process.off('unhandledRejection', handler);
  });

  it('Bug 2.4: no unhandled rejection when onBackgroundError itself throws', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache, new SingleFlight());

    const unhandled: unknown[] = [];
    const handler = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', handler);

    await shield.getOrSet('throw-handler-key', async () => 'v1', {
      ttlMs: 100,
      staleTtlMs: 5_000,
    });

    const envelope = cache.get('throw-handler-key');
    vi.spyOn(Date, 'now').mockReturnValue(envelope!.expiry + 1);

    const result = await shield.getOrSet(
      'throw-handler-key',
      async () => { throw new Error('loader fail'); },
      {
        ttlMs: 100,
        staleTtlMs: 5_000,
        onBackgroundError: () => { throw new Error('handler also fails'); },
      },
    );

    expect(result).toBe('v1');
    await flushAsyncWork();
    await delay(50);

    expect(unhandled).toHaveLength(0);

    process.off('unhandledRejection', handler);
  });

  it('Bug 2.4: LRU hot keys survive eviction when accessed', () => {
    const cache = new MemoryCacheAdapter<string>(3);
    const mkEnv = (v: string) => ({
      value: v,
      deltaMs: 1,
      expiry: Date.now() + 10_000,
      staleExpiry: Date.now() + 20_000,
    });

    cache.set('a', mkEnv('a'), 10_000);
    cache.set('b', mkEnv('b'), 10_000);
    cache.set('c', mkEnv('c'), 10_000);

    // Touch 'a' to make it recently used
    expect(cache.get('a')?.value).toBe('a');

    // Insert 'd' — should evict 'b' (oldest untouched), not 'a'
    cache.set('d', mkEnv('d'), 10_000);

    expect(cache.get('a')?.value).toBe('a');  // survived — was recently used
    expect(cache.get('b')).toBeUndefined();    // evicted — was oldest
    expect(cache.get('c')?.value).toBe('c');   // survived
    expect(cache.get('d')?.value).toBe('d');   // just inserted
  });

  it('Bug 2.4: MemoryCacheAdapter evicts expired entries on .size access', async () => {
    const cache = new MemoryCacheAdapter<string>(10);
    const mkEnv = (v: string) => ({
      value: v,
      deltaMs: 1,
      expiry: Date.now() + 50,
      staleExpiry: Date.now() + 100,
    });

    cache.set('exp-a', mkEnv('a'), 50);
    cache.set('exp-b', mkEnv('b'), 50);
    expect(cache.size).toBe(2);

    // Wait for hard TTL to expire
    await delay(100);

    expect(cache.size).toBe(0);
    expect(cache.get('exp-a')).toBeUndefined();
    expect(cache.get('exp-b')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// New feature tests: shouldCache, waitUntil, dynamic ttlMs, softPurge
// ---------------------------------------------------------------------------

describe('shouldCache', () => {
  it('skips caching when shouldCache returns false, still returns the value', async () => {
    const cache = new MemoryCacheAdapter<string | null>();
    const shield = new StampedeShield(cache, new SingleFlight());
    let calls = 0;

    const result = await shield.getOrSet(
      'miss-key',
      async () => { calls++; return null; },
      { ttlMs: 10_000, shouldCache: (v) => v !== null },
    );

    expect(result).toBeNull();      // value is still returned to caller
    expect(calls).toBe(1);
    expect(cache.size).toBe(0);    // nothing stored
  });

  it('caches when shouldCache returns true', async () => {
    const cache = new MemoryCacheAdapter<string | null>();
    const shield = new StampedeShield(cache, new SingleFlight());
    let calls = 0;

    const result = await shield.getOrSet(
      'hit-key',
      async () => { calls++; return 'real-value'; },
      { ttlMs: 10_000, shouldCache: (v) => v !== null },
    );

    expect(result).toBe('real-value');
    expect(calls).toBe(1);
    expect(cache.size).toBe(1);    // stored
  });

  it('calls loader again on the second call when shouldCache returned false the first time', async () => {
    const cache = new MemoryCacheAdapter<null>();
    const shield = new StampedeShield(cache, new SingleFlight());
    let calls = 0;

    await shield.getOrSet('k', async () => { calls++; return null; }, {
      ttlMs: 10_000,
      shouldCache: () => false,
    });
    await shield.getOrSet('k', async () => { calls++; return null; }, {
      ttlMs: 10_000,
      shouldCache: () => false,
    });

    expect(calls).toBe(2); // loader invoked twice — nothing was cached
  });
});

describe('waitUntil', () => {
  it('passes the background refresh promise to waitUntil', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache, new SingleFlight());
    const captured: Promise<unknown>[] = [];

    // Prime the cache with a stale entry (expiry = 0)
    const staleEnv = {
      value: 'stale',
      deltaMs: 1,
      expiry: Date.now() - 1,
      staleExpiry: Date.now() + 10_000,
    };
    cache.set('wk', staleEnv, 10_000);

    const result = await shield.getOrSet(
      'wk',
      async () => 'fresh',
      {
        ttlMs: 10_000,
        staleTtlMs: 10_000,
        waitUntil: (p) => captured.push(p),
      },
    );

    expect(result).toBe('stale');         // stale value returned immediately
    expect(captured).toHaveLength(1);     // background promise handed to waitUntil
    await captured[0];                    // let the refresh complete
    // After the refresh the cache should hold the fresh value
    const updated = await cache.get('wk');
    expect(updated?.value).toBe('fresh');
  });

  it('does not call waitUntil when there is no background refresh', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache, new SingleFlight());
    const captured: Promise<unknown>[] = [];

    // Fresh cache hit — no background refresh needed
    const freshEnv = {
      value: 'fresh',
      deltaMs: 1,
      expiry: Date.now() + 60_000,
      staleExpiry: Date.now() + 120_000,
    };
    cache.set('fk', freshEnv, 120_000);

    await shield.getOrSet('fk', async () => 'new', {
      ttlMs: 60_000,
      staleTtlMs: 60_000,
      waitUntil: (p) => captured.push(p),
    });

    expect(captured).toHaveLength(0);
  });
});

describe('dynamic ttlMs', () => {
  it('uses a short TTL for null values and long TTL for real values', async () => {
    const cache = new MemoryCacheAdapter<string | null>();
    const shield = new StampedeShield(cache, new SingleFlight());

    // Store a null result — should get short TTL
    await shield.getOrSet('null-key', async () => null, {
      ttlMs: (v) => (v === null ? 100 : 60_000),
    });
    const nullEntry = await cache.get('null-key');
    expect(nullEntry).not.toBeUndefined();
    // expiresAt should be within ~100ms window
    const nowAfterNull = Date.now();
    expect(nullEntry!.expiry).toBeLessThanOrEqual(nowAfterNull + 110);
    expect(nullEntry!.expiry).toBeGreaterThan(nowAfterNull - 10);

    // Store a real result — should get long TTL
    await shield.getOrSet('real-key', async () => 'data', {
      ttlMs: (v) => (v === null ? 100 : 60_000),
    });
    const realEntry = await cache.get('real-key');
    expect(realEntry).not.toBeUndefined();
    expect(realEntry!.expiry).toBeGreaterThan(Date.now() + 50_000);
  });

  it('dynamic ttlMs returning 0 skips caching entirely', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache, new SingleFlight());
    let calls = 0;

    await shield.getOrSet('skip-key', async () => { calls++; return 'v'; }, {
      ttlMs: () => 0,
    });
    await shield.getOrSet('skip-key', async () => { calls++; return 'v'; }, {
      ttlMs: () => 0,
    });

    expect(calls).toBe(2);         // nothing cached → loader called twice
    expect(cache.size).toBe(0);
  });

  it('throws RangeError for a dynamic ttlMs that returns a negative number', async () => {
    const shield = new StampedeShield(new MemoryCacheAdapter(), new SingleFlight());

    await expect(
      shield.getOrSet('bad', async () => 'v', { ttlMs: () => -1 }),
    ).rejects.toThrow(RangeError);
  });
});

describe('softPurge', () => {
  it('marks an entry as stale without removing it, so the next read gets the stale value', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache, new SingleFlight());
    let calls = 0;

    // Load once to populate cache
    await shield.getOrSet('pk', async () => { calls++; return 'v1'; }, {
      ttlMs: 60_000,
      staleTtlMs: 60_000,
    });
    expect(calls).toBe(1);

    // Soft-purge
    await shield.softPurge('pk');

    // Entry is still in cache but marked stale (expiry = 0)
    const purged = await cache.get('pk');
    expect(purged).not.toBeUndefined();
    expect(purged!.expiry).toBe(0);
    expect(purged!.value).toBe('v1'); // stale value still present
  });

  it('next getOrSet after softPurge returns stale value and triggers background refresh', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache, new SingleFlight());
    let calls = 0;
    const waitedPromises: Promise<unknown>[] = [];

    await shield.getOrSet('pk2', async () => { calls++; return 'v1'; }, {
      ttlMs: 60_000,
      staleTtlMs: 60_000,
    });

    await shield.softPurge('pk2');

    // Should return stale 'v1' immediately, kick off one refresh
    const result = await shield.getOrSet('pk2', async () => { calls++; return 'v2'; }, {
      ttlMs: 60_000,
      staleTtlMs: 60_000,
      waitUntil: (p) => waitedPromises.push(p),
    });

    expect(result).toBe('v1');           // stale value served immediately
    // loader has been called once for initial load + once for background refresh
    // (the refresh starts synchronously when stale is detected)
    if (waitedPromises.length > 0) {
      await waitedPromises[0];           // let refresh complete
    } else {
      await delay(50);
    }

    expect(calls).toBe(2);              // initial load + background refresh
    // After refresh, cache should have the new value
    const refreshed = await cache.get('pk2');
    expect(refreshed?.value).toBe('v2');
  });

  it('softPurge on a non-existent key is a no-op', async () => {
    const shield = new StampedeShield(new MemoryCacheAdapter(), new SingleFlight());
    await expect(shield.softPurge('no-such-key')).resolves.toBeUndefined();
  });

  it('softPurge on an expired stale entry deletes it rather than re-storing', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache, new SingleFlight());

    // Manually insert an entry whose stale window has already passed
    const expiredEnv = {
      value: 'old',
      deltaMs: 1,
      expiry: Date.now() - 200,
      staleExpiry: Date.now() - 100, // already expired
    };
    cache.set('expired', expiredEnv, 50_000); // physical TTL is generous

    await shield.softPurge('expired');

    // Should have been deleted (remainingPxMs === 0)
    expect(cache.size).toBe(0);
  });

  it('isolates default SingleFlight instances across separate StampedeShield instances', async () => {
    const userShield = new StampedeShield<{ kind: string }>(new MemoryCacheAdapter());
    const productShield = new StampedeShield<{ kind: string }>(new MemoryCacheAdapter());
    let releaseUser!: () => void;
    const userGate = new Promise<void>((resolve) => {
      releaseUser = resolve;
    });

    const userPromise = userShield.getOrSet('42', async () => {
      await userGate;
      return { kind: 'user' };
    });

    const productPromise = productShield.getOrSet('42', async () => ({ kind: 'product' }));
    await expect(productPromise).resolves.toEqual({ kind: 'product' });

    releaseUser();
    await expect(userPromise).resolves.toEqual({ kind: 'user' });
  });

  it('softPurge prevents an in-flight pre-purge loader from writing stale data as fresh', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache);
    let releaseStale!: (value: string) => void;
    const staleInFlight = new Promise<string>((resolve) => {
      releaseStale = resolve;
    });

    // Seed an initial cached entry so a background refresh is running during softPurge
    await shield.getOrSet('item:1', async () => 'v0', {
      ttlMs: 100,
      staleTtlMs: 5_000,
    });

    const staleEnvelope = cache.get('item:1')!;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(staleEnvelope.expiry + 1);

    let callNumber = 0;
    let releaseFresh!: (value: string) => void;
    const freshInFlight = new Promise<string>((resolve) => {
      releaseFresh = resolve;
    });

    const loader = async (): Promise<string> => {
      callNumber += 1;
      return callNumber === 1 ? staleInFlight : freshInFlight;
    };

    // Triggers pre-purge background refresh #1
    await expect(
      shield.getOrSet('item:1', loader, { ttlMs: 60_000, staleTtlMs: 5_000 }),
    ).resolves.toBe('v0');
    await flushAsyncWork();
    expect(callNumber).toBe(1);

    // Mutation occurs while refresh #1 is still in flight; softPurge invalidates refresh #1
    await shield.softPurge('item:1');

    // Next read triggers post-purge background refresh #2 while returning stale immediately
    await expect(
      shield.getOrSet('item:1', loader, { ttlMs: 60_000, staleTtlMs: 5_000 }),
    ).resolves.toBe('v0');
    await flushAsyncWork();
    expect(callNumber).toBe(2);

    // Pre-purge refresh #1 finishes with stale 'v1-stale' -> must NOT overwrite fresh state
    releaseStale('v1-stale');
    await flushAsyncWork();
    expect(cache.get('item:1')?.value).toBe('v0');
    expect(cache.get('item:1')?.expiry).toBe(0);

    // Post-purge refresh #2 finishes with 'v2-fresh' -> must populate cache as fresh
    releaseFresh('v2-fresh');
    await flushAsyncWork();
    expect(cache.get('item:1')?.value).toBe('v2-fresh');
    expect(cache.get('item:1')?.expiry).toBeGreaterThan(0);

    nowSpy.mockRestore();
  });

  it('softPurge avoids ABA race on backgroundRefreshes when an older refresh settles late', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache);
    let releaseFirst!: (value: string) => void;
    let releaseSecond!: (value: string) => void;
    const firstPromise = new Promise<string>((resolve) => { releaseFirst = resolve; });
    const secondPromise = new Promise<string>((resolve) => { releaseSecond = resolve; });

    await shield.getOrSet('aba-key', async () => 'v0', { ttlMs: 100, staleTtlMs: 5_000 });
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(cache.get('aba-key')!.expiry + 1);

    let calls = 0;
    const loader = async (): Promise<string> => {
      calls += 1;
      if (calls === 1) return firstPromise;
      if (calls === 2) return secondPromise;
      return 'unexpected-third-call';
    };

    // Start background refresh #1
    await shield.getOrSet('aba-key', loader, { ttlMs: 60_000, staleTtlMs: 5_000 });
    await flushAsyncWork();

    // softPurge + read starts background refresh #2
    await shield.softPurge('aba-key');
    await shield.getOrSet('aba-key', loader, { ttlMs: 60_000, staleTtlMs: 5_000 });
    await flushAsyncWork();
    expect(calls).toBe(2);

    // Refresh #1 finishes while #2 is still pending -> must NOT clear #2's active guard
    releaseFirst('v1-stale');
    await flushAsyncWork();

    // Another stale read while #2 is still running must coalesce with #2, not start #3
    await shield.getOrSet('aba-key', loader, { ttlMs: 60_000, staleTtlMs: 5_000 });
    await flushAsyncWork();
    expect(calls).toBe(2);

    releaseSecond('v2-fresh');
    await flushAsyncWork();
    expect(cache.get('aba-key')?.value).toBe('v2-fresh');

    nowSpy.mockRestore();
  });

  it('fails open on cache.get and cache.set errors when onCacheError is provided', async () => {
    const errors: Array<{ op: string; key: string; message: string }> = [];
    const brokenCache = {
      get: vi.fn().mockRejectedValue(new Error('redis read timeout')),
      set: vi.fn().mockRejectedValue(new Error('redis write readonly')),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const shield = new StampedeShield<string>(brokenCache);
    let loaderCalls = 0;

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        shield.getOrSetWithMeta(
          'resilient-key',
          async () => {
            loaderCalls += 1;
            await delay(10);
            return 'db-value';
          },
          {
            ttlMs: 30_000,
            staleTtlMs: 60_000,
            onCacheError: (err, op, key) => {
              errors.push({ op, key, message: (err as Error).message });
              throw new Error('hook error must be swallowed');
            },
          },
        ),
      ),
    );

    expect(loaderCalls).toBe(1);
    expect(results.every((r) => r.value === 'db-value')).toBe(true);
    expect(results.every((r) => r.status === 'miss')).toBe(true);
    expect(results.every((r) => r.cacheError === true)).toBe(true);
    expect(results.every((r) => r.coalescedCount === 10 && r.shared)).toBe(true);
    expect(errors.some((e) => e.op === 'get')).toBe(true);
    expect(errors.some((e) => e.op === 'set')).toBe(true);
  });

  it('rethrows cache errors when onCacheError is omitted', async () => {
    const brokenCache = {
      get: vi.fn().mockRejectedValue(new Error('redis down')),
      set: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const shield = new StampedeShield<string>(brokenCache);

    await expect(
      shield.getOrSet('strict-key', async () => 'fallback'),
    ).rejects.toThrow('redis down');
  });

  it('getOrSetWithMeta reports miss, fresh, XFetch, and stale telemetry accurately', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache);
    let calls = 0;
    let releaseRefresh!: (v: string) => void;
    const refreshGate = new Promise<string>((resolve) => {
      releaseRefresh = resolve;
    });

    const loader = async (): Promise<string> => {
      calls += 1;
      if (calls === 1) return 'v1';
      return refreshGate;
    };

    // 1. Cold miss (2 concurrent callers)
    const [miss1, miss2] = await Promise.all([
      shield.getOrSetWithMeta('meta-key', loader, { ttlMs: 1_000, staleTtlMs: 5_000 }),
      shield.getOrSetWithMeta('meta-key', loader, { ttlMs: 1_000, staleTtlMs: 5_000 }),
    ]);
    expect(miss1).toEqual({
      value: 'v1',
      status: 'miss',
      revalidated: false,
      shared: true,
      coalescedCount: 2,
      cacheError: false,
    });
    expect(miss2.status).toBe('miss');

    // 2. Fresh hit without XFetch
    const freshHit = await shield.getOrSetWithMeta('meta-key', loader, {
      ttlMs: 1_000,
      staleTtlMs: 5_000,
      beta: 0,
    });
    expect(freshHit).toEqual({
      value: 'v1',
      status: 'fresh',
      revalidated: false,
      shared: false,
      coalescedCount: 0,
      cacheError: false,
    });

    // 3. Stale hits after softPurge: only initiator reports revalidated: true
    await shield.softPurge('meta-key');
    const staleReads = await Promise.all([
      shield.getOrSetWithMeta('meta-key', loader, { ttlMs: 1_000, staleTtlMs: 5_000 }),
      shield.getOrSetWithMeta('meta-key', loader, { ttlMs: 1_000, staleTtlMs: 5_000 }),
      shield.getOrSetWithMeta('meta-key', loader, { ttlMs: 1_000, staleTtlMs: 5_000 }),
    ]);
    expect(staleReads.every((r) => r.status === 'stale' && r.value === 'v1')).toBe(true);
    expect(staleReads.filter((r) => r.revalidated)).toHaveLength(1);

    releaseRefresh('v2');
    await flushAsyncWork();
    expect(cache.get('meta-key')?.value).toBe('v2');
  });

  it('per-caller signal aborts only that caller in StampedeShield without cancelling shared load', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache);
    const ac1 = new AbortController();
    let release!: (v: string) => void;
    const gate = new Promise<string>((resolve) => { release = resolve; });

    const c1 = shield.getOrSet('sig-key', () => gate, { signal: ac1.signal });
    const c2 = shield.getOrSet('sig-key', () => gate);

    ac1.abort(new Error('request aborted'));
    await expect(c1).rejects.toThrow('request aborted');

    release('loaded');
    await expect(c2).resolves.toBe('loaded');
    expect(cache.get('sig-key')?.value).toBe('loaded');
  });

  it('softPurge supports fail-open onCacheError across get/set/delete', async () => {
    const ops: string[] = [];
    const brokenCache = {
      get: vi.fn().mockRejectedValue(new Error('read fail')),
      set: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const shield = new StampedeShield(brokenCache);

    await expect(
      shield.softPurge('k', {
        onCacheError: (_err, op) => {
          ops.push(op);
        },
      }),
    ).resolves.toBeUndefined();
    expect(ops).toEqual(['get']);
  });
});
