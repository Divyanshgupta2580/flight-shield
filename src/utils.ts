/**
 * Shared internal helpers for duration validation, safe cloning, timer unreffing,
 * and AbortSignal promise racing.
 */

export function validateNonNegativeDuration(name: string, value: number | undefined): void {
  if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
    throw new RangeError(`${name} must be a finite, non-negative number`);
  }
}

export function unrefTimer(timer: ReturnType<typeof setTimeout> | undefined): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    (timer as { unref(): void }).unref();
  }
}

export function createTimeoutError(): DOMException {
  return new DOMException('The operation was aborted due to timeout', 'TimeoutError');
}

export function cloneValue<T>(value: T, clone: boolean | ((val: T) => T) | undefined): T {
  if (clone === true) {
    try {
      return structuredClone(value);
    } catch {
      // structuredClone throws DataCloneError for functions, Symbols, Proxies, WeakMaps, etc.
      try {
        return JSON.parse(JSON.stringify(value)) as T;
      } catch {
        // Circular or non-JSON-serializable values without a custom cloner fall back to identity.
        return value;
      }
    }
  }

  if (typeof clone === 'function') {
    return clone(value);
  }

  return value;
}

export function raceWithAbort<T>(
  operation: Promise<T>,
  signal: AbortSignal,
  getAbortReason: (signal: AbortSignal) => unknown,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;

    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };

    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(getAbortReason(signal));
    };

    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }

    operation.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}
