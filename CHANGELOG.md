# Changelog

All notable changes to `flight-shield` are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

---

## [3.4.4] — 2026-12-04

### Documentation

- Updated `README.md` for npm and GitHub with a clean Helmet-style header (logo + heading, intro summary, and Quick start) without badge stickers, moving the `Map` comparison notes into the `Reference` section.

---

## [3.4.3] — 2026-12-04

### Added

- **Zero-dependency `createRedisAdapter(client, options?)`:** Structural adapter supporting `node-redis` v4/v5, `ioredis` (auto-detected), and Upstash Redis (`mode: 'upstash'`), with optional key `prefix`, custom serializers, and automatic `pxMs` (`ttlMs + staleTtlMs`) TTL handling.
- **Fail-open `onCacheError` on `StampedeShield`:** When `onCacheError(error, op, key)` is provided on `getOrSet()`, `getOrSetWithMeta()`, or `softPurge()`, cache read errors fall back to `loader` (coalesced through `SingleFlight`) and cache write/delete errors report cleanly without crashing requests.
- **`StampedeShield.getOrSetWithMeta()`:** Returns `{ value, status, revalidated, shared, coalescedCount, cacheError }` for cache hit/stale/miss observability and telemetry.
- **Per-caller `signal` in `FlightOptions<T>`:** Passing `req.signal` (or any `AbortSignal`) rejects only that caller on cancellation while allowing shared `SingleFlight` / `StampedeShield` upstream work and background SWR refreshes to finish for remaining callers.

### Documentation & Tooling

- Simplified the README "Why not a 10-line `Map`?" callout, updated quickstart/reference examples to use `createRedisAdapter`, removed the Socket badge from the README header, added `examples/04-redis-fail-open-and-meta.mjs`, and upgraded `.github/workflows/codeql.yml` to `github/codeql-action@v4`.

### Tests

- Added regression and unit tests for `createRedisAdapter`, `onCacheError`, `getOrSetWithMeta()`, and per-caller `signal` across `test/redis.test.ts`, `test/shield.test.ts`, and `test/singleflight.test.ts`. Total: **82 tests**.

---

## [3.4.2] — 2026-12-04

### Fixed

- **Isolated default `SingleFlight` per `StampedeShield` instance:** Separate `StampedeShield` instances no longer share `defaultSingleFlight` implicitly, preventing cross-domain data collisions when different shields look up identical keys concurrently.
- **`softPurge(key)` stale-write & background-refresh ABA race:** `softPurge` now bumps an active per-key purge epoch and evicts the active flight (`singleFlight.forget`), preventing slow pre-mutation loaders from writing stale data back as fresh, while tracking background refreshes via promise identity to avoid ABA cleanup races.
- **`SingleFlight` & `BatchFlight` timeout, abort, and event-loop fixes:** Replaced uncancelled `AbortSignal.timeout()` timers with `.unref()`'d timers cleared cleanly on settlement/abort, skipped invoking `fn` when `SingleFlight` is aborted synchronously before microtask execution, converted synchronous `wrap({ keyFn })` errors into rejected Promises, pre-serialized `BatchFlight.loadMany` keys before enqueueing to prevent partial-batch leaks, and kept `BatchFlight`'s active window timer ref'd while keys are queued so CLI/top-level-await scripts do not exit before flushing.
- **Public `.d.ts` IntelliSense & helper cleanup:** Extracted shared internal helpers into `src/utils.ts` and replaced internal bug-note prefixes in exported JSDoc blocks with user-facing documentation.

### Repository, Security & Examples

- Added GitHub Actions CI matrix across Node.js 20, 22, and 24 (`.github/workflows/ci.yml`), CodeQL static analysis (`.github/workflows/codeql.yml`), and Dependabot configuration (`.github/dependabot.yml`).
- Added structured GitHub bug report / feature request issue forms and pull request template (`.github/ISSUE_TEMPLATE/*`, `.github/pull_request_template.md`).
- Added runnable end-to-end scripts in `examples/` and comparison / "Why not a 10-line Map?" documentation and badges in `README.md`.

### Tests

- Added 9 new regression tests covering cross-`StampedeShield` isolation, `softPurge` stale-write & ABA protection, `SingleFlight` sync-abort/window-timeout/`wrap` errors, and `BatchFlight` `timeoutMs`, `keySerializer` validation, and active-window event-loop retention. Total: **72 tests**.

---

## [3.4.1] — 2026-11-29

### Documentation & Tooling

- Reorganized `README.md` into an understated Helmet-style layout with inline heading logo, concise `Quick start` and `Configuration` sections, and expanded `<details>` carets under `Reference` (including lifecycle/SWR state tables, framework recipes, XFetch tuning, and FAQ).
- Updated `SECURITY.md` with version support tiers, coordinated advisory disclosure timeline, and key-isolation / `clone` security boundaries.
- Added JSDoc documentation across exported types, classes, and methods (`SingleFlight`, `StampedeShield`, `MemoryCacheAdapter`, `BatchFlight`, `FlightOptions`, `FlightResult`, `BatchOptions`) so generated `.d.ts` / `.d.cts` files surface full IDE and coding-agent contracts.
- Fixed duplicate `ttlMs` property in `llms.txt` and expanded full exported TypeScript contracts and guardrails.
- Added GitHub community/governance files (`CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`) and included `assets/logo.svg` in the published npm tarball (`files`).
- Updated benchmark documentation with measured `node --expose-gc` mitata results (`9,000` -> `44` upstream calls, `-31.4%` burst heap allocation).

---

## [3.4.0] — 2026-11-25

### Added

- **`waitUntil` option on `StampedeShield.getOrSet()`**
  Passes the background SWR refresh promise to the platform's `waitUntil` hook
  (Vercel, Cloudflare Workers, Next.js App Router). Without this, serverless
  runtimes kill the in-flight refresh the moment the HTTP response is sent.
  ```ts
  shield.getOrSet(key, loader, { waitUntil: ctx.waitUntil.bind(ctx) });
  ```

- **`shouldCache` predicate on `StampedeShield.getOrSet()`**
  Return `false` to skip writing a result to the cache without affecting what
  the caller receives. Prevents cache-penetration attacks where bots request
  invalid keys that always miss, filling the cache with `null` entries.
  ```ts
  shield.getOrSet(key, loader, { shouldCache: (val) => val !== null });
  ```

- **Dynamic `ttlMs` on `StampedeShield.getOrSet()`**
  `ttlMs` now accepts `number | ((value: T) => number)`. Use the function form
  to assign different cache lifetimes based on the loaded value — e.g. a 5 s
  TTL for cache misses and a 5 min TTL for real objects.
  ```ts
  shield.getOrSet(key, loader, {
    ttlMs: (val) => val === null ? 5_000 : 300_000,
  });
  ```
  Returning `0` skips caching entirely for that call.

- **`StampedeShield.softPurge(key)`**
  Stampede-safe cache invalidation. After a DB mutation, `cache.delete(key)`
  removes the entry entirely and causes a thundering herd on the next burst.
  `softPurge` zeroes out only the *fresh* window (`expiry = 0`) while keeping
  the *stale* window alive — the next read returns the stale value instantly
  and triggers exactly one coalesced background refresh.
  ```ts
  await db.updateProduct(id, data);
  await shield.softPurge(`product:${id}`); // zero stampede
  ```

- **`AGENTS.md`** — guidance file for AI coding assistants (Copilot, Cursor,
  Gemini, Claude Code). Included in the published npm tarball.

- **`llms.txt`** — machine-readable package description following the emerging
  `llms.txt` convention. Included in the published npm tarball.

### Tests

- 12 new tests covering all four features (3 × `shouldCache`, 2 × `waitUntil`,
  3 × dynamic `ttlMs`, 4 × `softPurge`). Total: **63 tests**.

---

## [3.3.0] — 2026-11-23

### Fixed — BatchFlight & serializeKey (12 bugs total across v3.1–v3.3)

- **Bug 3.1 — Duplicate key safety in BatchFlight**
  Concurrent `load(1)` calls within the same window now share a single
  `waiters[]` array per deduplicated key. Previously a second `load(1)` could
  overwrite the first caller's resolver, leaving it pending forever.

- **Bug 3.2 — Map missing-key routes through `resolveEntry`**
  When `batchFn` returns a `Map` and a key is absent, the error is now
  wrapped in `BatchItemError` and routed through `resolveEntry()` so
  `loadMany()` returns a per-item `Error` instead of crashing the whole batch.
  Map lookups now try `rawKey` first then fall back to `serializedKey`.

- **Bug 3.3 — `loadMany([])` short-circuits**
  An empty array now returns `Promise.resolve([])` immediately without
  starting a batch timer or invoking `batchFn`.

- **Bug 3.4 — `serializeKey` edge-case crashes and collisions**
  - `BigInt` — previously threw `TypeError` from `JSON.stringify`
  - Circular objects — previously threw `RangeError: Maximum call stack size exceeded`
  - `Date` / `RegExp` — previously serialized to `"{}"` and collided
  - `NaN` / `Infinity` / `-Infinity` — previously all serialized to `"null"`
  - `Set([1, '1'])` — number and string elements now type-tagged (`n:1`, `s:1`)

### Tests

- 16 new regression tests (3 × dedup safety, 3 × Map lookup, 2 × empty
  `loadMany`, 10 × `serializeKey` edge cases). Total: **51 tests**.

---

## [3.2.0] — 2026-11-22

### Fixed — StampedeShield hardening

- **Bug 2.1 — Double background refresh race**
  A foreground cold miss coalescing with a running background refresh could
  trigger a second `startBackgroundRefresh`. Fixed with a `backgroundRefreshes`
  Set guard checked before every `singleFlight.do()` call.

- **Bug 2.2 — NaN trap in XFetch probabilistic expiry**
  `Math.random()` can return exactly `0`; `Math.log(0) = -Infinity`;
  `-Infinity * deltaMs * beta = NaN`; the refresh comparison silently
  evaluates to `false` and the XFetch early-refresh never fires.
  Fixed by clamping `Math.random()` to `≥ Number.EPSILON` and `deltaMs`
  to `≥ 1 ms`.

- **Bug 2.3 — Redis physical TTL discards `staleTtlMs`**
  `cache.set()` was called with `pxMs = ttlMs` only. Entries expired from
  the physical store before the stale window closed. Fixed: `pxMs = ttlMs + staleTtlMs`.
  `ShieldEnvelope` and `CacheAdapter` JSDoc updated for adapter authors.

- **Bug 2.4 — Unhandled rejection on background refresh failure**
  When `onBackgroundError` was omitted and the background loader threw, the
  rejection was unhandled. Now silently swallowed when no handler is provided;
  the handler's own throws are also caught.

### Tests

- 10 new tests. Total: **35 tests**.

---

## [3.1.0] — 2026-11-22

### Fixed — SingleFlight concurrency bugs

- **Bug 1.1 — ABA race in `removeEntry` / `forget()`**
  A flight completing at the same moment a new flight starts for the same key
  could cause the cleanup path to delete the new entry. Fixed by capturing a
  reference to the entry at creation and comparing with `===` before deletion.
  `forget()` now evicts without aborting; use `abort()` for hard cancellation.

- **Bug 1.2 — `structuredClone` throws `DataCloneError`**
  `clone: true` now wraps `structuredClone` in a try/catch and falls back to
  JSON round-trip then identity, so non-transferable values (functions,
  Symbols, Proxies, WeakMaps) don't crash all waiting callers.

- **Bug 1.3 — Timers and listeners keeping Node.js alive**
  All `setTimeout` calls are now `.unref()`'d. All `AbortSignal` listeners
  use `{ once: true }` and are explicitly removed in `removeEntry`.

- **Bug 1.4 — `wrap()` keying and `this` context loss**
  `wrap()` now uses `fn.apply(receiver, args)` to preserve method receiver
  context. The default serialized key includes `args.length` to distinguish
  zero-arg calls from explicit `undefined` arguments.

### Tests

- Initial 23 tests covering all four bug regressions plus core behaviour.

---

## [3.0.0] — 2026-11-04

### Added

- Initial public release with `SingleFlight`, `StampedeShield`,
  `BatchFlight`, `MemoryCacheAdapter`, and `serializeKey`.
- Full ESM + CJS dual build with 100% TypeScript type parity.
- Zero runtime dependencies.
- XFetch probabilistic early-expiry algorithm (Vattani et al., 2015).
- DataLoader-compatible `batchFn` API (Array or Map response).
- `AbortSignal` propagation through all three primitives.

---

[3.4.4]: https://github.com/mayankcodes-dev/flight-shield/compare/v3.4.3...v3.4.4
[3.4.3]: https://github.com/mayankcodes-dev/flight-shield/compare/v3.4.2...v3.4.3
[3.4.2]: https://github.com/mayankcodes-dev/flight-shield/compare/v3.4.1...v3.4.2
[3.4.1]: https://github.com/mayankcodes-dev/flight-shield/compare/v3.4.0...v3.4.1
[3.4.0]: https://github.com/mayankcodes-dev/flight-shield/compare/v3.3.0...v3.4.0
[3.3.0]: https://github.com/mayankcodes-dev/flight-shield/compare/v3.2.0...v3.3.0
[3.2.0]: https://github.com/mayankcodes-dev/flight-shield/compare/v3.1.0...v3.2.0
[3.1.0]: https://github.com/mayankcodes-dev/flight-shield/compare/v3.0.0...v3.1.0
[3.0.0]: https://github.com/mayankcodes-dev/flight-shield/releases/tag/v3.0.0
