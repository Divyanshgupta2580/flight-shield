import { serializeKey } from './serializer.js';
import {
  createTimeoutError,
  raceWithAbort,
  unrefTimer,
  validateNonNegativeDuration,
} from './utils.js';

/**
 * Configuration options for `BatchFlight`.
 */
export interface BatchOptions<K> {
  /** Flush immediately once this many unique keys are queued. @default 50 */
  maxBatchSize?: number;
  /** Maximum milliseconds to accumulate keys before flushing. @default 10 */
  maxWindowMs?: number;
  /** Deterministic key serializer used to deduplicate keys and match `Map` responses. @default serializeKey */
  keySerializer?: (key: K) => string;
  /** Maximum duration in milliseconds before aborting `batchFn` via `AbortSignal`. */
  timeoutMs?: number;
}

type BatchValue<V> = V | Error;
type BatchResponse<K, V> =
  | ReadonlyArray<BatchValue<V>>
  | ReadonlyMap<K, BatchValue<V>>;
type BatchLoader<K, V> = (
  keys: readonly K[],
  signal: AbortSignal,
) => Promise<BatchResponse<K, V>>;

interface PendingKey<K, V> {
  key: K;
  serializedKey: string;
  promise: Promise<V>;
  resolve: (value: V) => void;
  reject: (reason?: unknown) => void;
}

class BatchItemError {
  constructor(readonly error: Error) {}
}

const DEFAULT_MAX_BATCH_SIZE = 50;
const DEFAULT_MAX_WINDOW_MS = 10;

function validateBatchSize(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError('maxBatchSize must be a positive safe integer');
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('Batch operation aborted');
}

function isReadonlyMap<K, V>(value: unknown): value is ReadonlyMap<K, V> {
  if (value instanceof Map) {
    return true;
  }

  if (value === null || typeof value !== 'object') {
    return false;
  }

  const candidate = value as Partial<ReadonlyMap<K, V>>;
  return typeof candidate.entries === 'function' && typeof candidate.has === 'function';
}

/**
 * Coalesces individual `.load()` calls made within a time/size window into a
 * single deduplicated `batchFn` invocation.
 *
 * `batchFn` must return either an Array aligned one-for-one with `keys`
 * (mismatch rejects the whole batch) or a `Map<K, V | Error>`.
 */
export class BatchFlight<K, V> {
  private readonly batchFn: BatchLoader<K, V>;
  private readonly maxBatchSize: number;
  private readonly maxWindowMs: number;
  private readonly timeoutMs?: number;
  private readonly keySerializer: (key: K) => string;
  private readonly pending = new Map<string, PendingKey<K, V>>();
  private flushTimer?: ReturnType<typeof setTimeout>;

  constructor(batchFn: BatchLoader<K, V>, options: BatchOptions<K> = {}) {
    this.batchFn = batchFn;
    this.maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
    this.maxWindowMs = options.maxWindowMs ?? DEFAULT_MAX_WINDOW_MS;
    this.timeoutMs = options.timeoutMs;
    this.keySerializer = options.keySerializer ?? ((key) => serializeKey(key));

    validateBatchSize(this.maxBatchSize);
    validateNonNegativeDuration('maxWindowMs', this.maxWindowMs);
    validateNonNegativeDuration('timeoutMs', this.timeoutMs);
  }

  /** Returns the number of unique keys currently queued for the next batch flush. */
  get pendingCount(): number {
    return this.pending.size;
  }

  /** Queues `key` for the next batch flush and resolves with its individual value. */
  load(key: K): Promise<V> {
    try {
      const entry = this.enqueue(key);
      return entry.promise.catch((error: unknown) => {
        if (error instanceof BatchItemError) {
          throw error.error;
        }
        throw error;
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /** Queues multiple keys, short-circuiting `[]`, and preserves per-item `Error` entries instead of failing the batch. */
  async loadMany(keys: readonly K[]): Promise<Array<V | Error>> {
    if (keys.length === 0) {
      return [];
    }

    // Pre-serialize all keys before mutating pending so a throwing keySerializer
    // rejects cleanly without leaving partial entries queued.
    const serializedKeys = keys.map((key) => this.keySerializer(key));
    const entries = keys.map((key, index) => this.enqueue(key, serializedKeys[index]!));
    return Promise.all(
      entries.map((entry) =>
        entry.promise.then(
          (value) => value,
          (error: unknown) => {
            if (error instanceof BatchItemError) {
              return error.error;
            }
            throw error;
          },
        ),
      ),
    );
  }

  private enqueue(key: K, precomputedSerializedKey?: string): PendingKey<K, V> {
    const serializedKey = precomputedSerializedKey ?? this.keySerializer(key);
    const existing = this.pending.get(serializedKey);
    if (existing !== undefined) {
      return existing;
    }

    let resolve!: (value: V) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<V>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    const entry: PendingKey<K, V> = {
      key,
      serializedKey,
      promise,
      resolve,
      reject,
    };

    this.pending.set(serializedKey, entry);
    if (this.pending.size >= this.maxBatchSize) {
      this.flush();
    } else {
      this.scheduleFlush();
    }

    return entry;
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== undefined) {
      return;
    }

    // Keep the flush timer ref'd while pending keys are queued so CLI scripts
    // and top-level-await ESM entrypoints do not exit before the batch runs.
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, this.maxWindowMs);
  }

  /** Triggers an immediate flush of currently pending keys (no-op if empty). */
  flush(): void {
    if (this.pending.size === 0) {
      return;
    }

    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }

    const entries = Array.from(this.pending.values());
    this.pending.clear();
    const keys = entries.map(({ key }) => key);

    void this.executeBatch(entries, keys);
  }

  /**
   * Cancels any active flush timer and rejects all currently pending waiters
   * with `reason`, returning the number of cleared entries.
   */
  clear(reason?: unknown): number {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }

    const count = this.pending.size;
    if (count === 0) {
      return 0;
    }

    const entries = Array.from(this.pending.values());
    this.pending.clear();
    const rejection = reason !== undefined ? reason : new Error('BatchFlight cleared');
    for (const entry of entries) {
      entry.reject(rejection);
    }
    return count;
  }

  private async executeBatch(
    entries: readonly PendingKey<K, V>[],
    keys: readonly K[],
  ): Promise<void> {
    try {
      const response = await this.invokeBatch(keys);
      this.resolveBatch(entries, keys, response);
    } catch (error) {
      for (const entry of entries) {
        entry.reject(error);
      }
    }
  }

  private resolveBatch(
    entries: readonly PendingKey<K, V>[],
    keys: readonly K[],
    response: BatchResponse<K, V>,
  ): void {
    if (Array.isArray(response)) {
      if (response.length !== keys.length) {
        throw new Error(
          `Batch loader returned ${response.length} results for ${keys.length} keys; expected one result per key`,
        );
      }

      entries.forEach((entry, index) => {
        this.resolveEntry(entry, response[index]);
      });
      return;
    }

    if (isReadonlyMap<K, V>(response)) {
      const serializedResults = new Map<string, BatchValue<V>>();
      try {
        for (const [key, value] of response.entries()) {
          serializedResults.set(this.keySerializer(key), value);
        }
      } catch (error) {
        throw new Error(`Batch loader returned a map with an unserializable key: ${String(error)}`);
      }

      for (const entry of entries) {
        if (!serializedResults.has(entry.serializedKey)) {
          this.resolveEntry(entry, new Error(`Batch loader did not return a value for key ${entry.serializedKey}`));
          continue;
        }
        this.resolveEntry(entry, serializedResults.get(entry.serializedKey)!);
      }
      return;
    }

    throw new Error('Batch loader must return an array or Map');
  }

  private resolveEntry(entry: PendingKey<K, V>, value: BatchValue<V>): void {
    if (value instanceof Error) {
      entry.reject(new BatchItemError(value));
      return;
    }
    entry.resolve(value);
  }

  private invokeBatch(keys: readonly K[]): Promise<BatchResponse<K, V>> {
    const controller = new AbortController();
    const signal = controller.signal;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    if (this.timeoutMs !== undefined) {
      timeoutTimer = setTimeout(() => {
        controller.abort(createTimeoutError());
      }, this.timeoutMs);
      unrefTimer(timeoutTimer);
    }

    const operation = Promise.resolve().then(() => {
      if (signal.aborted) {
        return Promise.reject(abortReason(signal));
      }
      return this.batchFn(keys, signal);
    });

    return raceWithAbort(operation, signal, abortReason).finally(() => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
      }
    });
  }
}
