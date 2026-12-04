import type { CacheAdapter, ShieldEnvelope } from './shield.js';

/**
 * Minimal structural contract matching `node-redis` v4/v5 clients.
 */
export interface NodeRedisClientLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { PX?: number }): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

/**
 * Minimal structural contract matching `ioredis` v5+ clients and clusters.
 */
export interface IORedisClientLike {
  status?: string;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, pxToken: 'PX', pxMs: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

/**
 * Minimal structural contract matching `@upstash/redis` REST clients.
 */
export interface UpstashRedisClientLike {
  get<TData = unknown>(key: string): Promise<TData | null>;
  set(key: string, value: unknown, options?: { px?: number }): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
}

/** Supported Redis client instances accepted by `createRedisAdapter`. */
export type RedisClientLike =
  | NodeRedisClientLike
  | IORedisClientLike
  | UpstashRedisClientLike;

/** Configuration options for `createRedisAdapter`. */
export interface RedisAdapterOptions<T> {
  /** Optional prefix prepended to every cache key (e.g. `'app:v1:'`). */
  prefix?: string;
  /**
   * Command dialect used for `set(..., pxMs)`.
   * `'auto'` detects `ioredis` when `typeof client.status === 'string'` and otherwise uses `node-redis`.
   * @default 'auto'
   */
  mode?: 'auto' | 'node-redis' | 'ioredis' | 'upstash';
  /** Custom envelope serializer. @default JSON.stringify */
  serialize?: (envelope: ShieldEnvelope<T>) => string;
  /** Custom envelope deserializer. @default JSON.parse */
  deserialize?: (raw: string) => ShieldEnvelope<T>;
}

function resolveMode(
  client: RedisClientLike,
  requested: RedisAdapterOptions<unknown>['mode'],
): 'node-redis' | 'ioredis' | 'upstash' {
  if (requested !== undefined && requested !== 'auto') {
    return requested;
  }

  // ioredis clients (standalone and Cluster) expose a string `status` property;
  // node-redis v4/v5 clients do not.
  if (typeof (client as { status?: unknown }).status === 'string') {
    return 'ioredis';
  }

  return 'node-redis';
}

/**
 * Creates a zero-dependency `CacheAdapter<T>` backed by `node-redis` v4+, `ioredis`,
 * or Upstash Redis. Persists entries using `pxMs` (`ttlMs + staleTtlMs`) so
 * `StampedeShield` stale-while-revalidate windows work accurately across restarts and pods.
 */
export function createRedisAdapter<T>(
  client: RedisClientLike,
  options: RedisAdapterOptions<T> = {},
): CacheAdapter<T> {
  const prefix = options.prefix ?? '';
  const mode = resolveMode(client, options.mode);
  const serialize = options.serialize ?? ((envelope: ShieldEnvelope<T>) => JSON.stringify(envelope));
  const deserialize = options.deserialize ?? ((raw: string) => JSON.parse(raw) as ShieldEnvelope<T>);

  const formatKey = (key: string): string => (prefix.length > 0 ? `${prefix}${key}` : key);

  return {
    async get(key: string): Promise<ShieldEnvelope<T> | undefined> {
      const raw = await (client as { get(k: string): Promise<unknown> }).get(formatKey(key));
      if (raw === null || raw === undefined) {
        return undefined;
      }
      if (typeof raw === 'string') {
        return deserialize(raw);
      }
      // REST clients like @upstash/redis may return an already-parsed object.
      return raw as ShieldEnvelope<T>;
    },

    async set(key: string, envelope: ShieldEnvelope<T>, pxMs: number): Promise<void> {
      const fullKey = formatKey(key);
      const ttlMs = Math.ceil(pxMs);
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        await (client as { del(k: string): Promise<unknown> }).del(fullKey);
        return;
      }

      const payload = serialize(envelope);
      if (mode === 'ioredis') {
        await (client as IORedisClientLike).set(fullKey, payload, 'PX', ttlMs);
        return;
      }
      if (mode === 'upstash') {
        await (client as UpstashRedisClientLike).set(fullKey, payload, { px: ttlMs });
        return;
      }

      await (client as NodeRedisClientLike).set(fullKey, payload, { PX: ttlMs });
    },

    async delete(key: string): Promise<void> {
      await (client as { del(k: string): Promise<unknown> }).del(formatKey(key));
    },
  };
}
