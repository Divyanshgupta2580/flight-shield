# <img src="./assets/logo.svg" alt="" width="32" height="32" align="absmiddle" /> flight-shield

`flight-shield` helps protect Node.js services from redundant upstream I/O by coalescing concurrent identical requests, guarding caches against stampedes, and micro-batching sequential reads. It has zero runtime dependencies, targets Node.js 20+, and ships ESM and CJS builds with TypeScript types.

## Quick start

```sh
npm install flight-shield
```

```ts
import {
  singleFlight,
  StampedeShield,
  MemoryCacheAdapter,
  BatchFlight,
} from "flight-shield";

// 1. Coalesce concurrent identical calls into one upstream execution
const user = await singleFlight.do(
  `user:${id}`,
  (signal) => db.getUser(id, signal),
);

// 2. Cache with stale-while-revalidate and XFetch stampede protection
const shield = new StampedeShield(new MemoryCacheAdapter());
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
// SingleFlight: isolate caller references and bound flight lifetime
const user = await singleFlight.do(
  `user:${id}`,
  (signal) => db.getUser(id, signal),
  { timeoutMs: 2_000, clone: true, maxFlightWindowMs: 500 },
);

// StampedeShield: dynamic TTL, miss filtering, serverless keepalive, soft purge
const item = await shield.getOrSet(
  `item:${id}`,
  (signal) => db.getItem(id, signal),
  {
    ttlMs: (val) => (val === null ? 5_000 : 300_000),
    staleTtlMs: 120_000,
    beta: 1,
    shouldCache: (val) => val !== null,
    waitUntil: ctx.waitUntil.bind(ctx),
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

export const defaultSingleFlight: SingleFlight;
export const singleFlight: SingleFlight; // alias of defaultSingleFlight
```

### Options (`FlightOptions<T>`)

| Option | Type | Default | Behavior |
|---|---|---|---|
| `timeoutMs` | `number` | `undefined` | Aborts the internal `AbortSignal` after `timeoutMs` ms and rejects all waiters. Must be finite and `>= 0`. |
| `clone` | `boolean \| ((val: T) => T)` | `false` | Clones the resolved value per caller (including initiator). `true` uses `structuredClone`, falling back to `JSON.parse(JSON.stringify(v))`, then identity if uncloneable. |
| `maxFlightWindowMs` | `number` | `undefined` | Evicts the active key from the in-flight map after `maxFlightWindowMs` ms without aborting running work; subsequent callers start a new flight. Timer is `.unref()`'d. |

### `FlightResult<T>`

| Field | Type | Description |
|---|---|---|
| `value` | `T` | Resolved payload for this caller. |
| `shared` | `boolean` | `true` when `coalescedCount > 1`. |
| `coalescedCount` | `number` | Total callers attached to this flight. |

### `wrap()`, `forget()`, and `abort()`

```ts
// Preserves `this` context for class/object methods and distinguishes
// `fn()` from `fn(undefined)` when `keyFn` is omitted.
const loadUser = singleFlight.wrap(
  async (id: string) => db.getUser(id),
  { keyFn: (id) => `user:${id}`, clone: true },
);

// forget(key): evicts key from in-flight map without aborting waiters
// (subsequent callers start a fresh flight; current waiters finish undisturbed).
singleFlight.forget("user:42");

// abort(key): evicts key AND aborts the AbortController, rejecting all waiters.
singleFlight.abort("user:42");
```

Note: `wrap(fn)` invokes `fn.apply(receiver, args)` with the original call arguments (it does not inject `signal` into `fn`'s arguments). Use `singleFlight.do(key, (signal) => ...)` when the upstream needs cancellation propagation.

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
  softPurge(key: string): Promise<void>;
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
| `onBackgroundError` | `(error: unknown, key: string) => void \| Promise<void>` | `undefined` | Invoked if a background refresh rejects; omissions and throws inside this hook are caught safely. |
| `clone` | `boolean \| ((val: T) => T)` | `false` | Applied once when `getOrSet` returns cached or loaded values. |
| `timeoutMs` | `number` | `undefined` | Aborts the `loader` `AbortSignal` via `SingleFlight`. |
| `maxFlightWindowMs` | `number` | `undefined` | Forwarded to `SingleFlight` for foreground loads. |

### `softPurge(key)` invalidation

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

`MemoryCacheAdapter<T>`: bounded LRU cache in memory (`new MemoryCacheAdapter(maxEntries)` or `new MemoryCacheAdapter({ maxEntries })`, default `1_000`, positive safe integer). `cache.size` evicts expired entries before returning count.

### Redis adapter examples

Using `redis` (node-redis v4+):

```ts
import { createClient } from "redis";
import { StampedeShield, type CacheAdapter, type ShieldEnvelope } from "flight-shield";

const redis = createClient();

class RedisCacheAdapter<T> implements CacheAdapter<T> {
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

export const shield = new StampedeShield(new RedisCacheAdapter());
```

Using `ioredis`:

```ts
import Redis from "ioredis";
import { StampedeShield, type CacheAdapter, type ShieldEnvelope } from "flight-shield";

const redis = new Redis();

class IORedisCacheAdapter<T> implements CacheAdapter<T> {
  async get(key: string): Promise<ShieldEnvelope<T> | undefined> {
    const raw = await redis.get(key);
    return raw ? (JSON.parse(raw) as ShieldEnvelope<T>) : undefined;
  }

  async set(key: string, envelope: ShieldEnvelope<T>, pxMs: number): Promise<void> {
    if (pxMs <= 0) return;
    await redis.set(key, JSON.stringify(envelope), "PX", Math.ceil(pxMs));
  }

  async delete(key: string): Promise<void> {
    await redis.del(key);
  }
}

export const shield = new StampedeShield(new IORedisCacheAdapter());
```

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
<summary>Agent integration, primitive selection, and error matrix</summary>

Machine-readable specifications ship inside the published package at [`AGENTS.md`](./AGENTS.md) and [`llms.txt`](./llms.txt).

### Selecting the right primitive

| Workload | Primitive | Reason |
|---|---|---|
| Multiple concurrent callers invoke the exact same read operation with the same key | `SingleFlight` | Collapses *N* concurrent calls to 1 with optional `clone` and `AbortSignal`. |
| Read-heavy resource with acceptable staleness window | `StampedeShield` | Instant cached hits, single background SWR refresh, XFetch early expiry, `shouldCache`, `softPurge`, and `waitUntil`. |
| Many distinct IDs loaded independently within one tick/window (e.g. GraphQL N+1) | `BatchFlight` | Groups uncoordinated `.load(id)` calls into one `batchFn(ids)` round-trip. |

### Constraints and non-goals

- **Process-local only**: `SingleFlight`, `MemoryCacheAdapter`, and `BatchFlight` coordinate work within a single Node.js process. For multi-pod coordination, back `StampedeShield` with a shared `CacheAdapter` (e.g. Redis) and keep `BatchFlight` scoped per request or per worker.
- **Do not coalesce writes**: Mutations (`INSERT`, `UPDATE`, `DELETE`) carry distinct caller intent and must not share a flight.
- **Use `softPurge()` after writes**: Prefer `shield.softPurge(key)` over `cache.delete(key)` when `staleTtlMs > 0` so invalidation does not induce a cold read stampede.

### Error matrix

| Failure source | `SingleFlight` | `StampedeShield` | `BatchFlight` |
|---|---|---|---|
| Upstream loader rejects | Waiters for that flight reject; key evicted for fresh retry | Cold foreground load rejects; background SWR failure serves stale and calls `onBackgroundError` | All keys in that batch reject |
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
npm test              # 63 regression tests via vitest
npm run build         # ESM + CJS + .d.ts / .d.cts via tsup
npm run check:exports # publint validation
npm run check:types   # publint + @arethetypeswrong/cli tarball check
npm run bench         # build + mitata coalescing benchmark
```

</details>

## License

[MIT](./LICENSE) — see [CHANGELOG](./CHANGELOG.md), [Contributing](./CONTRIBUTING.md), [Code of Conduct](./CODE_OF_CONDUCT.md), and [Security](./SECURITY.md).
