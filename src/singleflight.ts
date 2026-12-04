import { serializeKey } from './serializer.js';
import {
  cloneValue,
  createTimeoutError,
  raceWithAbort,
  unrefTimer,
  validateNonNegativeDuration,
} from './utils.js';

/**
 * Configuration options for a `SingleFlight` execution.
 */
export interface FlightOptions<T> {
  /** Maximum duration in milliseconds before aborting the flight via `AbortSignal` and rejecting waiters. */
  timeoutMs?: number;
  /** Clone resolved values per caller (`true` uses `structuredClone` with JSON/identity fallback; or supply a custom cloner). */
  clone?: boolean | ((val: T) => T);
  /** Maximum coalesce window in milliseconds before evicting the key so new callers start a fresh flight. */
  maxFlightWindowMs?: number;
  /**
   * Optional per-caller `AbortSignal`. When this signal aborts, only this caller's
   * returned Promise rejects — the shared upstream flight continues for remaining callers.
   */
  signal?: AbortSignal;
}

/**
 * Result returned by `SingleFlight.doWithMeta()`.
 */
export interface FlightResult<T> {
  /** Resolved payload (cloned per caller when `clone` is enabled). */
  value: T;
  /** `true` when multiple callers shared this flight execution. */
  shared: boolean;
  /** Total number of callers coalesced onto this flight. */
  coalescedCount: number;
}

interface FlightEntry<T> {
  controller: AbortController;
  signal: AbortSignal;
  promise: Promise<T>;
  callers: number;
  timer?: ReturnType<typeof setTimeout>;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  abortListener?: () => void;
}

const DEFAULT_SINGLETON_KEY = Symbol.for('flight-shield.default');

function getAbortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('The flight was aborted');
}

function getCallerAbortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

/**
 * Deduplicates concurrent async operations keyed by string so N identical
 * callers share a single upstream execution.
 */
export class SingleFlight {
  private readonly inflight = new Map<string, FlightEntry<unknown>>();

  /** Number of active keys currently in flight. */
  get inFlightCount(): number {
    return this.inflight.size;
  }

  /** Executes `fn` once per active `key` and returns value plus coalescing metadata. */
  doWithMeta<T>(
    key: string,
    fn: (signal: AbortSignal) => Promise<T>,
    options?: FlightOptions<T>,
  ): Promise<FlightResult<T>> {
    validateNonNegativeDuration('timeoutMs', options?.timeoutMs);
    validateNonNegativeDuration('maxFlightWindowMs', options?.maxFlightWindowMs);

    const callerSignal = options?.signal;
    if (callerSignal?.aborted) {
      return Promise.reject(getCallerAbortReason(callerSignal));
    }

    const current = this.inflight.get(key) as FlightEntry<T> | undefined;
    if (current !== undefined) {
      current.callers += 1;
      return this.resultFor(current, options, callerSignal);
    }

    const entry = this.createEntry(fn, options);
    this.inflight.set(key, entry as FlightEntry<unknown>);
    this.installWindowTimer(key, entry, options?.maxFlightWindowMs);

    entry.abortListener = () => {
      this.removeEntry(key, entry);
    };
    entry.signal.addEventListener('abort', entry.abortListener, { once: true });
    if (entry.signal.aborted) {
      entry.abortListener();
    }

    // Cleanup on settlement clears both inflight entry and timeout timer.
    const onSettled = (): void => {
      this.clearTimeoutTimer(entry);
      this.removeEntry(key, entry);
    };
    void entry.promise.then(onSettled, onSettled);

    return this.resultFor(entry, options, callerSignal);
  }

  /** Executes `fn` once per active `key` and shares the resolved value or error across concurrent callers. */
  do<T>(
    key: string,
    fn: (signal: AbortSignal) => Promise<T>,
    options?: FlightOptions<T>,
  ): Promise<T> {
    return this.doWithMeta(key, fn, options).then(({ value }) => value);
  }

  /**
   * Wraps an async function or method so concurrent calls with matching arguments
   * share a single execution, preserving the receiver `this` context.
   */
  wrap<Args extends unknown[], T>(
    fn: (...args: Args) => Promise<T>,
    options?: FlightOptions<T> & { keyFn?: (...args: Args) => string },
  ): (...args: Args) => Promise<T> {
    const { keyFn, ...flightOptions } = options ?? {};
    const self = this;

    // Regular function preserves call-site `this` for class/object methods.
    return function (this: unknown, ...args: Args): Promise<T> {
      let key: string;
      try {
        key = keyFn === undefined
          ? serializeKey({ __len: args.length, __args: args })
          : keyFn(...args);
      } catch (error) {
        return Promise.reject(error);
      }
      const receiver = this;
      return self.do(key, () => fn.apply(receiver, args), flightOptions);
    };
  }

  /**
   * Evicts `key` from the in-flight map so subsequent callers start a fresh flight,
   * without aborting existing waiters (Go `singleflight.Group.Forget` semantics).
   */
  forget(key: string): boolean {
    const entry = this.inflight.get(key);
    if (entry === undefined) {
      return false;
    }

    this.removeEntry(key, entry);
    return true;
  }

  /**
   * Evicts `key` and aborts its shared `AbortSignal`, rejecting all waiting callers.
   */
  abort(key: string): boolean {
    const entry = this.inflight.get(key);
    if (entry === undefined) {
      return false;
    }

    this.clearTimeoutTimer(entry);
    this.removeEntry(key, entry);
    entry.controller.abort(new Error(`Flight aborted: ${key}`));
    return true;
  }

  private createEntry<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    options?: FlightOptions<T>,
  ): FlightEntry<T> {
    const controller = new AbortController();
    const signal = controller.signal;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    if (options?.timeoutMs !== undefined) {
      timeoutTimer = setTimeout(() => {
        controller.abort(createTimeoutError());
      }, options.timeoutMs);
      unrefTimer(timeoutTimer);
    }

    const operation = Promise.resolve().then(() => {
      if (signal.aborted) {
        return Promise.reject(getAbortReason(signal));
      }
      return fn(signal);
    });
    const promise = raceWithAbort(operation, signal, getAbortReason);

    return {
      controller,
      signal,
      promise,
      callers: 1,
      timeoutTimer,
    };
  }

  private resultFor<T>(
    entry: FlightEntry<T>,
    options?: FlightOptions<T>,
    callerSignal?: AbortSignal,
  ): Promise<FlightResult<T>> {
    const resultPromise = entry.promise.then((value) => {
      const coalescedCount = entry.callers;
      return {
        value: cloneValue(value, options?.clone),
        shared: coalescedCount > 1,
        coalescedCount,
      };
    });

    if (callerSignal === undefined) {
      return resultPromise;
    }

    return raceWithAbort(resultPromise, callerSignal, getCallerAbortReason);
  }

  private installWindowTimer<T>(
    key: string,
    entry: FlightEntry<T>,
    maxFlightWindowMs: number | undefined,
  ): void {
    if (maxFlightWindowMs === undefined) {
      return;
    }

    const timer = setTimeout(() => {
      this.removeEntry(key, entry);
    }, maxFlightWindowMs);
    entry.timer = timer;
    unrefTimer(timer);
  }

  private clearTimeoutTimer<T>(entry: FlightEntry<T>): void {
    if (entry.timeoutTimer !== undefined) {
      clearTimeout(entry.timeoutTimer);
      entry.timeoutTimer = undefined;
    }
  }

  private removeEntry<T>(key: string, entry: FlightEntry<T>): void {
    // Reference-checked ABA guard: only delete if `key` still points to this entry.
    if (this.inflight.get(key) === entry) {
      this.inflight.delete(key);
    }

    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }

    if (entry.abortListener !== undefined) {
      entry.signal.removeEventListener('abort', entry.abortListener);
      entry.abortListener = undefined;
    }
  }
}

type GlobalWithSingleton = typeof globalThis & { [key: symbol]: unknown };

function getDefaultSingleFlight(): SingleFlight {
  const globalScope = globalThis as GlobalWithSingleton;
  const existing = globalScope[DEFAULT_SINGLETON_KEY];

  if (existing !== undefined && typeof (existing as SingleFlight).do === 'function') {
    return existing as SingleFlight;
  }

  const instance = new SingleFlight();
  globalScope[DEFAULT_SINGLETON_KEY] = instance;
  return instance;
}

/** Process-wide default `SingleFlight` singleton stored on `globalThis`. */
export const defaultSingleFlight = getDefaultSingleFlight();
/** Alias for `defaultSingleFlight`. */
export const singleFlight = defaultSingleFlight;
