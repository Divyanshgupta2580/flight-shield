# <img src="./assets/logo.svg" alt="" width="32" height="32" align="absmiddle" /> flight-shield

[![npm version](https://img.shields.io/npm/v/flight-shield)](https://www.npmjs.com/package/flight-shield)
[![npm downloads](https://img.shields.io/npm/dm/flight-shield)](https://www.npmjs.com/package/flight-shield)
[![CI](https://github.com/mayankcodes-dev/flight-shield/actions/workflows/ci.yml/badge.svg)](https://github.com/mayankcodes-dev/flight-shield/actions/workflows/ci.yml)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](https://www.npmjs.com/package/flight-shield)
[![License: MIT](https://img.shields.io/npm/l/flight-shield)](./LICENSE)

`flight-shield` helps protect Node.js services from redundant upstream I/O by coalescing concurrent identical requests, guarding caches against stampedes, and micro-batching sequential reads. It has zero runtime dependencies, targets Node.js 20+, and ships ESM and CJS builds with TypeScript types.

### Why not a 10-line `Map<string, Promise>`?

A quick `Map` works in a demo, then breaks under real traffic:
- **Shared object mutations:** One caller changing a returned object corrupts it for every concurrent caller (`clone: true` prevents this).
- **Disconnect & timeout leaks:** Cancelling one HTTP request can kill everyone else's flight — or leave slow work and timers hanging after timeouts (`signal` + `timeoutMs`).
- **Cache purge races:** Slow queries that started before an update can overwrite fresh writes once they finish (`softPurge()` prevents this).
- **Redis hiccups & early expiry:** Dropping a Redis packet crashes the route unless cache errors fail open (`onCacheError`), and wrong TTL math drops stale fallbacks (`createRedisAdapter()` handles this).

See [examples/](./examples/README.md) for runnable demos.

## Quick start

```sh
npm install flight-shield
```

```ts
import {
  singleFlight,
  StampedeShield,
  MemoryCacheAdapter,
  createRedisAdapter,
  BatchFlight,
} from "flight-shield";

// 1. Coalesce concurrent identical calls into one upstream execution
const user = await singleFlight.do(
  `user:${id}`,
  (signal) => db.getUser(id, signal),
);

// 2. Cache with SWR + XFetch (in-memory or Redis in 2 lines)
const shield = new StampedeShield(new MemoryCacheAdapter());
// const shield = new StampedeShield(createRedisAdapter(redisClient));
const product = await shield.getOrSet(
  `product:${id}`,
  (signal) => db.getProduct(id, signal),
  { ttlMs: 30_000, staleTtlMs: 120_000 },
);

// 3. Collect individual loads in a window into one batch request
const userBatch = new BatchFlight<number, User>(
  (ids, signal) => db.getUsersByIds(ids, signal),
  { maxBatchSize: 50, maxWindowMs: 10 },
);
const alice = await userBatch.load(1);
```

See the collapsible [Reference](#reference) sections below for full API signatures, Redis adapters, serialization rules, error contracts, and agent integration notes.

## Configuration

Every primitive exposes per-call or per-instance options with safe defaults:

```ts
// SingleFlight: isolate caller references, bound flight lifetime, and support per-caller cancel
const user = await singleFlight.do(
  `user:${id}`,
  (signal) => db.getUser(id, signal),
  { timeoutMs: 2_000, clone: true, maxFlightWindowMs: 500, signal: req.signal },
);

// StampedeShield: dynamic TTL, fail-open Redis errors, telemetry, soft purge
const { value: item, status, shared } = await shield.getOrSetWithMeta(
  `item:${id}`,
  (signal) => db.getItem(id, signal),
  {
    ttlMs: (val) => (val === null ? 5_000 : 300_000),
    staleTtlMs: 120_000,
    beta: 1,
    shouldCache: (val) => val !== null,
    waitUntil: ctx.waitUntil.bind(ctx),
    onCacheError: (err, op, key) => logger.warn({ err, op, key }),
    onBackgroundError: (err, key) => logger.warn({ err, key }),
  },
);
await shield.softPurge(`item:${id}`);

// BatchFlight: control batch ceiling, collection window, and key identity
const batch = new BatchFlight<string, Record>(
  (keys, signal) => fetchRecords(keys, signal),
  { maxBatchSize: 50, maxWindowMs: 10, timeoutMs: 3_000 },
);
```

---

## Reference

<details>
<summary>SingleFlight — concurrent call deduplication and lifecycle control</summary>

Collapses concurrent calls sharing the same string `key` into a single execution of `fn`. Subsequent calls made after the active flight settles start a new flight.

### Signatures

```ts
class SingleFlight {
  get inFlightCount(): number;
  do<T>(key: string, fn: (signal: AbortSignal) => Promise<T>, options?: FlightOptions<T>): Promise<T>;
  doWithMeta<T>(key: string, fn: (signal: AbortSignal) => Promise<T>, options?: FlightOptions<T>): Promise<FlightResult<T>>;
  wrap<Args extends unknown[], T>(
    fn: (...args: Args) => Promise<T>,
    options?: FlightOptions<T> & { keyFn?: (...args: Args) => string },
  ): (...args: Args) => Promise<T>;
  forget(key: string): boolean;
  abort(key: string): boolean;
}

export const defaultSingleFlight: SingleFlight; // singleton on globalThis
export const singleFlight: SingleFlight;        // alias of defaultSingleFlight
```

### Options (`FlightOptions<T>`)

| Option | Type | Default | Behavior |
|---|---|---|---|
| `timeoutMs` | `number` | `undefined` | Aborts the internal `AbortSignal` after `timeoutMs` ms and rejects all waiters. Must be finite and `>= 0`. |
| `clone` | `boolean \| ((val: T) => T)` | `false` | Clones the resolved value per caller (including initiator). `true` tries `structuredClone`, falls back to `JSON.parse(JSON.stringify(v))`, then identity if uncloneable (functions, symbols, circular without `toJSON`). |
| `maxFlightWindowMs` | `number` | `undefined` | Evicts the active key from the in-flight map after `maxFlightWindowMs` ms without aborting running work; subsequent callers start a new flight. Timer is `.unref()`'d. |
| `signal` | `AbortSignal` | `undefined` | Per-caller cancellation signal (e.g. `req.signal`). Rejects only that caller if aborted, leaving the shared upstream flight running for remaining callers. |

### `FlightResult<T>`

| Field | Type | Description |
|---|---|---|
| `value` | `T` | Resolved payload for this caller. |
| `shared` | `boolean` | `true` when `coalescedCount > 1`. |
| `coalescedCount` | `number` | Total callers attached to this flight. |

### Lifecycle methods (`wrap`, `forget`, `abort`, `inFlightCount`)

| API | Effect on in-flight map | Effect on `AbortSignal` / active waiters | Return |
|---|---|---|---|
| `forget(key)` | Evicts `key` if present (ABA reference-checked) | Does **not** abort; current waiters finish undisturbed | `boolean` (`true` if found) |
| `abort(key)` | Evicts `key` immediately | Fires `AbortController.abort()`; all waiters reject | `boolean` (`true` if found) |
| `timeoutMs` | Evicts `key` when timeout aborts `signal` | Fires `AbortSignal.timeout(timeoutMs)`; all waiters reject | — |
| `maxFlightWindowMs` | Evicts `key` when timer fires | Running work & current waiters settle normally | — |

```ts
// Instantiate an isolated SingleFlight instance for separate domains/subsystems
import { SingleFlight, singleFlight } from "flight-shield";

const authFlights = new SingleFlight();
console.log(authFlights.inFlightCount); // 0

// Preserves `this` context for class/object methods and distinguishes
// `fn()` from `fn(undefined)` when `keyFn` is omitted.
const loadUser = singleFlight.wrap(
  async (id: string) => db.getUser(id),
  { keyFn: (id) => `user:${id}`, clone: true },
);

// Telemetry / observability with doWithMeta
const { value, shared, coalescedCount } = await singleFlight.doWithMeta(
  `user:${id}`,
  (signal) => db.getUser(id, signal),
);
if (shared) {
  metrics.increment("coalesced_waiters", { coalescedCount });
}
```

Note: `wrap(fn)` forwards the original call arguments (`fn.apply(receiver, args)`) without injecting `signal`. Use `singleFlight.do(key, (signal) => ...)` whenever cancellation propagation via `AbortSignal` is needed.

</details>

<details>
<summary>StampedeShield and CacheAdapter — SWR, XFetch, shouldCache, dynamic ttlMs, waitUntil, softPurge</summary>

Provides a stale-while-revalidate (SWR) cache layer with XFetch probabilistic early-expiry and in-flight coalescing via `SingleFlight`.

### Signatures

```ts
class StampedeShield<T> {
  readonly cache: CacheAdapter<T>;
  readonly singleFlight: SingleFlight;

  constructor(cache?: CacheAdapter<T>, singleFlightInstance?: SingleFlight);
  getOrSet(
    key: string,
    loader: (signal: AbortSignal) => Promise<T>,
    options?: ShieldOptions<T>,
  ): Promise<T>;
  getOrSetWithMeta(
    key: string,
    loader: (signal: AbortSignal) => Promise<T>,
    options?: ShieldOptions<T>,
  ): Promise<ShieldResult<T>>;
  softPurge(key: string, options?: Pick<ShieldOptions<T>, "onCacheError">): Promise<void>;
}
```

### Options (`ShieldOptions<T>` extends `FlightOptions<T>`)

| Option | Type | Default | Behavior |
|---|---|---|---|
| `ttlMs` | `number \| ((value: T) => number)` | `60_000` | Fresh lifetime in ms. Function form computes TTL after `loader` resolves; returning `0` skips caching; returning negative or non-finite throws `RangeError`. |
| `staleTtlMs` | `number` | `0` | Additional stale-serving window in ms after `ttlMs`. Total store lifetime passed to `CacheAdapter.set` is `resolvedTtlMs + staleTtlMs`. |
| `beta` | `number` | `1` | XFetch aggressiveness (`0` disables probabilistic early refresh). Finite and `>= 0`. |
| `shouldCache` | `(value: T) => boolean` | `undefined` | Evaluated after `loader` resolves. Returning `false` returns `value` to callers without storing it in `cache`. |
| `waitUntil` | `(promise: Promise<unknown>) => void` | `undefined` | Receives background refresh promises so serverless runtimes (Cloudflare Workers, Vercel, Next.js `unstable_after`) do not terminate refreshes early. |
| `onCacheError` | `(error: unknown, op: "get" \| "set" \| "delete", key: string) => void \| Promise<void>` | `undefined` | Fail-open hook invoked when `cache.get`, `set`, or `delete` rejects (e.g. Redis timeouts). Cache reads fall back to `loader`; cache writes still return the loaded value. |
| `onBackgroundError` | `(error: unknown, key: string) => void \| Promise<void>` | `undefined` | Invoked if a background refresh rejects; omissions and throws inside this hook are caught safely. |
| `clone` | `boolean \| ((val: T) => T)` | `false` | Applied once when `getOrSet` returns cached or loaded values. |
| `timeoutMs` | `number` | `undefined` | Aborts the `loader` `AbortSignal` via `SingleFlight`. |
| `maxFlightWindowMs` | `number` | `undefined` | Forwarded to `SingleFlight` for foreground loads. |
| `signal` | `AbortSignal` | `undefined` | Per-caller `AbortSignal`; rejects only that caller without cancelling shared foreground loads or background SWR refreshes. |

### `ShieldResult<T>` (`getOrSetWithMeta`)

| Field | Type | Description |
|---|---|---|
| `value` | `T` | Resolved payload for this caller. |
| `status` | `"fresh" \| "stale" \| "miss"` | Whether the response came from fresh cache, stale cache, or an upstream load. |
| `revalidated` | `boolean` | `true` when this call initiated an async SWR or XFetch background refresh. |
| `shared` | `boolean` | `true` when multiple callers coalesced onto a cold/expired upstream flight. |
| `coalescedCount` | `number` | Total callers attached to the upstream flight (`0` on cache hits). |
| `cacheError` | `boolean` | `true` when a cache read or write failed and fell back via `onCacheError`. |

### Read state machine (`getOrSet`)

| Cache state | Condition (`now = Date.now()`) | Caller response | Upstream loader work |
|---|---|---|---|
| Fresh hit | `now < envelope.expiry` and XFetch condition `false` | Immediate `envelope.value` | None |
| Fresh hit (XFetch early trigger) | `now < envelope.expiry` and `now - max(1, deltaMs) * beta * ln(max(EPSILON, rand)) >= expiry` | Immediate `envelope.value` | At most 1 background refresh (guarded per key) |
| Stale hit | `envelope.expiry <= now < envelope.staleExpiry` | Immediate `envelope.value` | At most 1 background refresh (coalesced via `SingleFlight`) |
| Cold miss / hard expired | Absent or `now >= envelope.staleExpiry` | Waits on coalesced foreground flight | At most 1 foreground load (all concurrent callers wait together) |

### Cache-penetration protection & `softPurge(key)`

```ts
// Pattern A: never cache missing rows (every lookup hits DB, burst still coalesces)
const userA = await shield.getOrSet(`user:${id}`, () => db.findUser(id), {
  ttlMs: 300_000,
  shouldCache: (v) => v !== null,
});

// Pattern B: short negative-cache TTL for nulls, long TTL for real objects
const userB = await shield.getOrSet(`user:${id}`, () => db.findUser(id), {
  ttlMs: (v) => (v === null ? 5_000 : 300_000),
  staleTtlMs: 60_000,
});
```

Use `shield.softPurge(key)` after writes instead of `cache.delete(key)` when `staleTtlMs > 0`. It rewrites `envelope.expiry = 0` while keeping `envelope.staleExpiry` and remaining `pxMs` intact (or deletes the entry if `staleExpiry` has already elapsed). The next read returns stale data immediately and initiates one background refresh.

### `CacheAdapter<T>`, `ShieldEnvelope<T>`, and `MemoryCacheAdapter<T>`

```ts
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
```

Contract for custom adapters:
- Always expire stored entries using `pxMs` (equal to `ttlMs + staleTtlMs`), not `envelope.expiry`. Using `envelope.expiry` drops stale entries before the stale window runs.
- Return `undefined` or `null` on a miss.

`MemoryCacheAdapter<T>`: bounded LRU cache in memory (`new MemoryCacheAdapter(maxEntries)` or `new MemoryCacheAdapter({ maxEntries })`, default `1_000`, positive safe integer). `cache.size` evicts expired entries before returning count; `.get(key)` promotes the entry to most-recently-used; `.clear()` removes all entries.

### Redis adapter (2-line setup via `createRedisAdapter`)

`createRedisAdapter(client, options?)` works with `node-redis` v4/v5, `ioredis`, and Upstash Redis (`mode: "upstash"`) with zero extra dependencies, and automatically persists using `pxMs` (`ttlMs + staleTtlMs`).

```ts
// Using node-redis v4/v5:
import { createClient } from "redis";
import { StampedeShield, createRedisAdapter } from "flight-shield";

const redis = await createClient().connect();
export const shield = new StampedeShield(createRedisAdapter(redis, { prefix: "app:" }));
```

```ts
// Using ioredis (auto-detected):
import Redis from "ioredis";
import { StampedeShield, createRedisAdapter } from "flight-shield";

export const shield = new StampedeShield(createRedisAdapter(new Redis(), { prefix: "app:" }));
```

Options for `createRedisAdapter`: `{ prefix?, mode?: "auto" | "node-redis" | "ioredis" | "upstash", serialize?, deserialize? }`.

</details>

<details>
<summary>BatchFlight — adaptive micro-batching and response contracts</summary>

Accumulates individual `.load(key)` calls over a sliding window (`maxWindowMs`) up to `maxBatchSize` unique keys and invokes `batchFn(keys, signal)` once per batch.

### Signatures

```ts
interface BatchOptions<K> {
  maxBatchSize?: number; // default: 50 (positive safe integer)
  maxWindowMs?: number;  // default: 10 (finite >= 0)
  keySerializer?: (key: K) => string; // default: serializeKey
  timeoutMs?: number;    // default: undefined (finite >= 0)
}

class BatchFlight<K, V> {
  constructor(
    batchFn: (
      keys: readonly K[],
      signal: AbortSignal,
    ) => Promise<ReadonlyArray<V | Error> | ReadonlyMap<K, V | Error>>,
    options?: BatchOptions<K>,
  );

  load(key: K): Promise<V>;
  loadMany(keys: readonly K[]): Promise<Array<V | Error>>;
}
```

### Behavioral invariants

1. **In-window deduplication**: Concurrent calls to `load(k)` (or `loadMany([k, k])`) resolving to the same serialized key coalesce onto one pending entry. `batchFn` receives unique `keys` only.
2. **Array response length check**: When `batchFn` returns an Array, `response.length` must equal `keys.length` (the deduplicated slice passed to `batchFn`). Mismatches reject all callers in that batch with an explicit length-mismatch `Error` to prevent off-by-one cross-key leaks (for example SQL `WHERE id IN (...)` returning fewer rows than requested keys).
3. **Map response matching**: When `batchFn` returns a `Map` (or `ReadonlyMap`), keys are indexed through `keySerializer` (default `serializeKey`), so equivalent object keys still match across serialization boundaries. Missing keys reject or return per-item `Error`s rather than throwing across sibling keys.
4. **Per-item errors**: Values in `Array` or `Map` that are `instanceof Error` reject only that key in `.load()`, and resolve as `Error` instances at the corresponding index in `.loadMany()`.
5. **Empty input**: `loadMany([])` resolves immediately to `[]` without starting a flush timer or calling `batchFn`.
6. **Batch timer**: Flush timers call `.unref()` so idle batches do not hold the Node.js event loop open.

### Safe SQL `WHERE id IN (...)` / `ANY($1)` pattern

SQL databases return rows in arbitrary order and omit missing IDs. Always index rows by key or map them back in `keys` order:

```ts
const users = new BatchFlight<number, User>(async (ids, signal) => {
  const rows = await db.query<User>(
    "SELECT * FROM users WHERE id = ANY($1)",
    [ids],
    { signal },
  );
  // Option 1: Return a Map (missing IDs automatically become per-item errors)
  return new Map(rows.map((row) => [row.id, row]));

  // Option 2: Or map into an aligned Array matching `ids.length`
  // const byId = new Map(rows.map((row) => [row.id, row]));
  // return ids.map((id) => byId.get(id) ?? new Error(`User ${id} not found`));
});
```

</details>

<details>
<summary>serializeKey — deterministic type-tagged key serialization</summary>

Converts arbitrary JavaScript values into canonical, type-tagged strings safe for `Map` keys and cache identifiers.

```ts
import { serializeKey } from "flight-shield";

serializeKey({ b: 2, a: 1 }) === serializeKey({ a: 1, b: 2 }); // true
serializeKey(new Set(["b", "a"])) === serializeKey(new Set(["a", "b"])); // true
serializeKey(new Set([1, "1"])); // distinct: number:1 vs string:"1"
```

### Type tagging rules

| Input | Output format | Notes |
|---|---|---|
| `null` / `undefined` | `null` / `undefined` | Distinct tags |
| `string` / `boolean` | `string:"..."` / `boolean:true` | Prevents `"1"` vs `1` collision |
| `number` | `number:NaN`, `number:-0`, `number:Infinity`, `number:-Infinity`, `number:42` | Special IEEE-754 values distinguished |
| `bigint` | `bigint:123n` | Safe without `JSON.stringify` crash |
| `symbol` | `symbol:global:"k"` or `symbol:Symbol(...)` | Global registry symbols distinguished |
| `Date` | `date:"2026-..."` or `date:Invalid Date` | Distinguishes timestamps vs plain `{}` |
| `RegExp` | `regexp:"src"/"flags"` | Source and flags preserved |
| `Array` | `array:[...]` | Sparse slots encoded as `hole` |
| `Set` / `Map` | Sorted canonical entries | Order-independent serialization |
| Plain & class objects | Sorted enumerable keys | Unreadable getters encoded as `unreadable` |
| Circular references | `ref:N` | Tracked per serialization via `WeakMap` |

</details>

<details>
<summary>Framework and runtime recipes — HTTP APIs, Next.js, Cloudflare Workers, GraphQL</summary>

### Next.js App Router (`unstable_after` + `softPurge`)

```ts
import { unstable_after as waitUntil } from "next/server";
import { StampedeShield } from "flight-shield";
import { redisAdapter } from "@/lib/cache";

const productShield = new StampedeShield(redisAdapter);

export async function getProduct(id: string) {
  return productShield.getOrSet(
    `product:${id}`,
    (signal) => fetch(`https://api.internal/products/${id}`, { signal }).then((r) => r.json()),
    {
      ttlMs: 30_000,
      staleTtlMs: 300_000,
      waitUntil,
      shouldCache: (p) => p !== null,
      clone: true,
    },
  );
}

export async function updateProduct(id: string, patch: unknown) {
  await db.products.update(id, patch);
  await productShield.softPurge(`product:${id}`);
}
```

### Cloudflare Workers (`ctx.waitUntil`)

```ts
import { StampedeShield, MemoryCacheAdapter } from "flight-shield";

const isolateShield = new StampedeShield(new MemoryCacheAdapter(500));

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const key = new URL(request.url).pathname;
    const data = await isolateShield.getOrSet(
      `route:${key}`,
      (signal) => fetchOrigin(key, signal),
      {
        ttlMs: 15_000,
        staleTtlMs: 120_000,
        waitUntil: ctx.waitUntil.bind(ctx),
        onBackgroundError: (err, k) => console.warn("SWR refresh failed", k, err),
      },
    );
    return Response.json(data);
  },
};
```

### GraphQL / Request-scoped `BatchFlight` (eliminating N+1 without cross-user leakage)

Create request-dependent `BatchFlight` instances per HTTP request in GraphQL/API context so auth headers or tenant scopes never mix:

```ts
function createLoaders(viewerTenantId: string) {
  return {
    users: new BatchFlight<number, User>(async (ids, signal) => {
      const rows = await db.getUsersForTenant(viewerTenantId, ids, signal);
      return new Map(rows.map((u) => [u.id, u]));
    }),
  };
}
```

### HTTP upstream `AbortSignal` passthrough

`SingleFlight`, `StampedeShield`, and `BatchFlight` pass an `AbortSignal` into loader callbacks so timeouts cancel underlying `fetch()` or driver queries cleanly:

```ts
const payload = await singleFlight.do(
  `external:${serializeKey(params)}`,
  (signal) => fetch(url, { signal }).then((res) => res.json()),
  { timeoutMs: 1_500 },
);
```

</details>

<details>
<summary>Comparison, XFetch tuning, module formats, and FAQ</summary>

### Choosing a primitive

| Situation | Use |
|---|---|
| Hot endpoint receives 100 simultaneous requests for the exact same uncached key | `singleFlight.do()` |
| Read endpoint tolerates brief staleness and needs instant responses during refresh | `StampedeShield` |
| Loop or GraphQL resolvers trigger dozens of `findById(id)` calls in one tick | `BatchFlight` |
| Need order-independent canonical string keys from nested objects, `BigInt`, `Set`, `Map` | `serializeKey()` |

### How `flight-shield` compares

| Feature | `flight-shield` | `dataloader` | `async-cache-dedupe` | `bentocache` |
|---|---|---|---|---|
| Runtime dependencies | `0` | `0` | `1+` (cache/store deps) | Multi-driver |
| In-flight `SingleFlight` coalescing | Built-in (`forget`, `abort`, `clone`, `timeoutMs`, per-caller `signal`) | Per-request cache only | Built-in | Built-in |
| SWR + XFetch probabilistic early refresh | Built-in + `softPurge` + `waitUntil` + `onCacheError` + `createRedisAdapter` | No | SWR only (no XFetch) | Grace periods (no XFetch) |
| Windowed N+1 micro-batching | Built-in (`BatchFlight`) | Built-in | No | No |
| Circular / `BigInt` / `Set` / `Map` key serializer | Built-in (`serializeKey`) | `cacheKeyFn` | Custom serialize | String keys |

### Tuning `StampedeShield` (`ttlMs`, `staleTtlMs`, `beta`)

- **Conservative baseline:** `ttlMs: 30_000, staleTtlMs: 120_000, beta: 1` (XFetch standard default).
- **Aggressive pre-warming:** raise `beta` to `2`–`3` for slow loaders where expiry spikes are costly.
- **Deterministic expiry (no early refresh):** set `beta: 0`; refresh only triggers once `now >= expiry` inside `staleTtlMs`.
- **Disable SWR entirely (pure cached single-flight):** set `staleTtlMs: 0, beta: 0`.

### Exports and runtime compatibility

| Target | Entry | Types | Notes |
|---|---|---|---|
| ESM (`import`) | `./dist/index.js` | `./dist/index.d.ts` | `"type": "module"`, Node.js `>= 20.0.0` |
| CommonJS (`require`) | `./dist/index.cjs` | `./dist/index.d.cts` | Verified via `@arethetypeswrong/cli` |
| Tree-shaking | — | — | `"sideEffects": false` |

### FAQ

- **Is `flight-shield` distributed across multiple pods?** No. All coordination is process-local. Share cache state across instances by implementing `CacheAdapter` against Redis or Memcached.
- **Should write operations (`POST`, `PATCH`, `DELETE`) be coalesced?** No. Only coalesce idempotent reads where every waiter expects an identical result.
- **What happens if `batchFn` returns fewer rows than unique `keys`?** Array responses whose length differs from `keys.length` reject the entire batch cleanly instead of shifting results across callers. Return a `Map<K, V | Error>` when partial keys may be missing.
- **Why does `softPurge(key)` beat `cache.delete(key)`?** Deleting a key removes the stale fallback, causing the next concurrent read burst to block on a cold miss. `softPurge(key)` keeps the stale value available so readers return immediately while one background refresh updates the store.

</details>

<details>
<summary>Agent integration, constraints, and error matrix</summary>

Machine-readable specifications ship inside the published package at [`AGENTS.md`](./AGENTS.md) and [`llms.txt`](./llms.txt).

### Critical invariants for automated code generation

- **Do not coalesce mutations**: Writes (`INSERT`, `UPDATE`, `DELETE`) carry distinct caller intent and must never share a flight.
- **Pass `pxMs`, never `envelope.expiry`, to Redis TTLs**: `CacheAdapter.set(key, envelope, pxMs)` passes `ttlMs + staleTtlMs` as `pxMs`. Expiring keys on `envelope.expiry` deletes stale entries prematurely and breaks SWR.
- **Always pass `waitUntil` in serverless environments**: Runtimes such as Cloudflare Workers, Vercel Functions, and Next.js App Router freeze or cancel background promises once the HTTP response finishes unless registered with `waitUntil`.
- **Use `shield.softPurge(key)` after writes**: Avoid `cache.delete(key)` when `staleTtlMs > 0`.
- **Scope multi-tenant keys explicitly**: Always embed tenant/auth identifiers inside keys (`tenant:${tenantId}:...`).

### Error matrix

| Failure source | `SingleFlight` | `StampedeShield` | `BatchFlight` |
|---|---|---|---|
| Upstream loader rejects | Waiters for that flight reject; key evicted for fresh retry | Cold foreground load rejects; background SWR failure serves stale and calls `onBackgroundError` | All keys in that batch reject |
| Cache backend rejects | — | Throws unless `onCacheError` is passed (which fails open to `loader` / returns value) | — |
| Per-caller `signal` aborts | Rejects only that caller; shared flight continues | Rejects only that caller; foreground/background loads continue | — |
| `timeoutMs` expires | `AbortSignal` aborts; waiters reject | Loader `AbortSignal` aborts; cold load rejects | Batch `AbortSignal` aborts; batch rejects |
| Item-level `Error` in batch result | — | — | Only that key rejects in `load()`; returned inline in `loadMany()` |
| Missing key in `Map` batch result | — | — | Treated as per-item `Error` |
| Length mismatch in `Array` batch result | — | — | Entire batch rejects with length-mismatch `Error` |
| Uncloneable value with `clone: true` | Falls back `structuredClone` -> JSON -> original ref | Same fallback | — |

</details>

<details>
<summary>Benchmarks, tests, and package verification</summary>

Measured with [mitata](https://github.com/evanwashere/mitata) (`node --expose-gc benchmarks/coalesce.bench.mjs`) on Node.js v26.13.1 (x64-win32), AMD Ryzen 5 5600H, 200 concurrent callers, 10 ms simulated upstream I/O:

| Measurement | Without coalescing | With `SingleFlight` | Delta |
|---|---:|---:|---|
| Single 200-caller burst upstream calls | 200 | 1 | 200x fewer upstream calls |
| Single 200-caller burst heap delta | +231.61 KiB | +158.84 KiB | -31.4% heap allocation |
| Mitata full run upstream executions | 9,000 | 44 | -99.5% total upstream calls |
| Mitata p99 allocation range (per iter) | 244.94 KiB | 139.53 KiB | -43.0% p99 memory |
| `serializeKey` (nested object + BigInt + Map) | — | 14.63 µs/iter | 68,337 ops/s |

Note on burst wall-clock time: coalesced callers share a single I/O round-trip (10 ms) plus microtask fan-out, yielding ~16 ms average iteration time in mitata (`16.23 ms` baseline vs `16.54 ms` coalesced under unbounded in-memory concurrency). Real database pools amplify throughput savings because baseline calls queue on finite connection limits.

### Local development commands

```sh
npm install
npm test              # regression tests via vitest
npm run build         # ESM + CJS + .d.ts / .d.cts via tsup
npm run check:exports # publint validation
npm run check:types   # publint + @arethetypeswrong/cli tarball check
npm run bench         # build + mitata coalescing benchmark
```

</details>

## License

[MIT](./LICENSE) — see [CHANGELOG](./CHANGELOG.md), [Contributing](./CONTRIBUTING.md), [Code of Conduct](./CODE_OF_CONDUCT.md), and [Security](./SECURITY.md).
