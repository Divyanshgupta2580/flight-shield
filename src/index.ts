export { BatchFlight } from './batch.js';
export type { BatchOptions } from './batch.js';
export { createRedisAdapter } from './redis.js';
export type {
  IORedisClientLike,
  NodeRedisClientLike,
  RedisAdapterOptions,
  RedisClientLike,
  UpstashRedisClientLike,
} from './redis.js';
export { serializeKey } from './serializer.js';
export { MemoryCacheAdapter, StampedeShield } from './shield.js';
export {
  defaultSingleFlight,
  singleFlight,
  SingleFlight,
} from './singleflight.js';
export type { FlightOptions, FlightResult } from './singleflight.js';
export type {
  CacheAdapter,
  CacheHitStatus,
  CacheOperation,
  ShieldEnvelope,
  ShieldOptions,
  ShieldResult,
} from './shield.js';

export const flightShield = 'flight-shield';
