# AGENTS.md — flight-shield

Machine-readable guide for AI coding assistants using `flight-shield`.

## Package Summary

`flight-shield` is a zero-dependency Node.js (>= 20) / TypeScript toolkit (ESM + CJS dual build with `.d.ts` and `.d.cts` type parity) that prevents redundant upstream calls via three primitives and a deterministic key serializer:

| Export | Kind | Purpose | Use when |
|---|---|---|---|
| `singleFlight` / `defaultSingleFlight` / `SingleFlight` | Value / Class | Deduplicate concurrent calls by string key | Multiple callers invoke the same read concurrently with identical parameters |
| `StampedeShield` + `MemoryCacheAdapter` | Classes | SWR cache with XFetch early refresh + stampede protection | Caching read results where stale data may be served during background refresh |
| `BatchFlight` | Class | Micro-batch uncoordinated `.load(key)` calls | Resolving N+1 lookup patterns across independent handlers/resolvers |
| `serializeKey` | Function | Canonical, type-tagged key stringification | Building deterministic keys from nested objects, Sets, Maps, BigInts, Dates, RegExps |

## Patterns

### 1. Concurrent read deduplication (`SingleFlight`)

```ts
import { singleFlight } from "flight-shield";

const user = await singleFlight.do(
  `user:${id}`,
  (signal) => db.getUser(id, signal),
  { timeoutMs: 2_000, clone: true },
);

// Or auto-key an existing method (note: fn receives original args, not AbortSignal)
const getUser = singleFlight.wrap(
  async (id: string) => db.getUser(id),
  { keyFn: (id) => `user:${id}`, clone: true },
);
```

### 2. SWR + XFetch cache with miss protection and serverless keepalive (`StampedeShield`)

```ts
import { StampedeShield, MemoryCacheAdapter } from "flight-shield";

const shield = new StampedeShield<Resource | null>(new MemoryCacheAdapter(10_000));

// Cache miss -> 1 upstream call; concurrent misses coalesce
// Cache hit (fresh) -> returned immediately; XFetch may schedule 1 background refresh
// Cache hit (stale) -> stale value returned immediately + 1 background refresh
const data = await shield.getOrSet(
  `resource:${id}`,
  (signal) => fetchResource(id, signal),
  {
    ttlMs: (val) => (val === null ? 5_000 : 60_000),
    staleTtlMs: 300_000,
    beta: 1,
    shouldCache: (val) => val !== null,
    clone: true,
    waitUntil: ctx.waitUntil.bind(ctx), // Cloudflare Workers / Vercel / Next.js unstable_after
    onBackgroundError: (err, key) => logger.warn({ err, key }),
  },
);
```

### 3. Stampede-safe invalidation after writes (`softPurge`)

```ts
// Avoid: hard deletion induces a cold stampede on next concurrent read burst
// await cache.delete(`product:${id}`);

// Preferred: expires fresh window (expiry = 0) while keeping stale window intact
await db.updateProduct(id, patch);
await shield.softPurge(`product:${id}`);
```

### 4. Custom `CacheAdapter<T>` contract (Redis)

```ts
import type { CacheAdapter, ShieldEnvelope } from "flight-shield";

// CRITICAL: Set physical TTL using `pxMs` (= ttlMs + staleTtlMs), NOT `envelope.expiry`.
class RedisAdapter<T> implements CacheAdapter<T> {
  async get(key: string): Promise<ShieldEnvelope<T> | undefined> {
    const raw = await redis.get(key);
    return raw ? (JSON.parse(raw) as ShieldEnvelope<T>) : undefined;
  }
  async set(key: string, envelope: ShieldEnvelope<T>, pxMs: number): Promise<void> {
    if (pxMs <= 0) return;
    await redis.set(key, JSON.stringify(envelope), { PX: Math.ceil(pxMs) });
  }
  async delete(key: string): Promise<void> {
    await redis.del(key);
  }
}
```

### 5. N+1 batching (`BatchFlight`)

```ts
import { BatchFlight } from "flight-shield";

// batchFn receives deduplicated unique keys only.
// Return either Array matching `keys.length` or Map<K, V | Error>.
const userLoader = new BatchFlight<number, User>(
  (ids, signal) => db.query("SELECT * FROM users WHERE id = ANY($1)", [ids], { signal }),
  { maxBatchSize: 100, maxWindowMs: 10 },
);

const user = await userLoader.load(userId);
const results = await userLoader.loadMany([1, 2, 3]); // Array<User | Error>
```

## Exported TypeScript Contracts

```ts
interface FlightOptions<T> {
  timeoutMs?: number;
  clone?: boolean | ((val: T) => T);
  maxFlightWindowMs?: number;
}

interface FlightResult<T> {
  value: T;
  shared: boolean;
  coalescedCount: number;
}

interface ShieldEnvelope<T> {
  value: T;
  deltaMs: number;
  expiry: number;
  staleExpiry: number;
}

interface CacheAdapter<T> {
  get(key: string): ShieldEnvelope<T> | null | undefined | Promise<ShieldEnvelope<T> | null | undefined>;
  set(key: string, envelope: ShieldEnvelope<T>, pxMs: number): void | Promise<void>;
  delete(key: string): void | Promise<void>;
}

interface ShieldOptions<T> extends FlightOptions<T> {
  ttlMs?: number | ((value: T) => number);
  staleTtlMs?: number;
  beta?: number;
  shouldCache?: (value: T) => boolean;
  waitUntil?: (promise: Promise<unknown>) => void;
  onBackgroundError?: (error: unknown, key: string) => void | Promise<void>;
}

interface BatchOptions<K> {
  maxBatchSize?: number;
  maxWindowMs?: number;
  keySerializer?: (key: K) => string;
  timeoutMs?: number;
}
```

## Critical Rules for Agents

- Do NOT coalesce write mutations (`INSERT`, `UPDATE`, `DELETE`).
- Use `shield.softPurge(key)` rather than `cache.delete(key)` when `staleTtlMs > 0`.
- Pass `waitUntil` in serverless runtimes (`ctx.waitUntil.bind(ctx)`, Next.js `unstable_after`) so background SWR refreshes complete.
- Never discard `pxMs` in `CacheAdapter.set(key, envelope, pxMs)`: `pxMs` equals `ttlMs + staleTtlMs`.
- Ensure `BatchFlight` `batchFn` returning an Array preserves exact 1:1 length with the deduplicated `keys` parameter; otherwise return a `Map<K, V | Error>`.
- Distinguish `singleFlight.forget(key)` (evicts key, existing waiters settle normally) from `singleFlight.abort(key)` (evicts key and aborts `AbortSignal`).
- All coordination is process-local; scope `BatchFlight` per-request when context-dependent and back `StampedeShield` with a shared cache (e.g. Redis) across processes. Each `StampedeShield` instance isolates its own `SingleFlight` coordinator by default unless a shared instance is passed explicitly, and `softPurge(key)` invalidates in-flight pre-purge loads so stale results do not overwrite fresh cache entries.

## Package Metadata

- **Name:** `flight-shield`
- **Version:** 3.4.2
- **License:** MIT
- **Node.js:** >= 20.0.0
- **Dependencies:** 0 runtime dependencies
- **Repository:** https://github.com/mayankcodes-dev/flight-shield
