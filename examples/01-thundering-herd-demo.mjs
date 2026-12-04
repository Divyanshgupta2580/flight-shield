import { singleFlight } from 'flight-shield';

const CALLERS = 200;
const DB_LATENCY_MS = 20;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let unguardedQueries = 0;
async function getUserUncoalesced(id) {
  unguardedQueries += 1;
  await delay(DB_LATENCY_MS);
  return { id, name: 'Ada Lovelace', roles: ['admin'] };
}

let guardedQueries = 0;
async function getUserFromDb(id, signal) {
  guardedQueries += 1;
  await delay(DB_LATENCY_MS);
  if (signal.aborted) {
    throw signal.reason;
  }
  return { id, name: 'Ada Lovelace', roles: ['admin'] };
}

console.log(`Simulating ${CALLERS} concurrent requests for user:42 (${DB_LATENCY_MS}ms DB latency)...\n`);

const t0 = performance.now();
await Promise.all(Array.from({ length: CALLERS }, () => getUserUncoalesced('42')));
const unguardedMs = (performance.now() - t0).toFixed(1);

const t1 = performance.now();
const results = await Promise.all(
  Array.from({ length: CALLERS }, () =>
    singleFlight.doWithMeta(
      'user:42',
      (signal) => getUserFromDb('42', signal),
      { clone: true, timeoutMs: 1_000 },
    ),
  ),
);
const guardedMs = (performance.now() - t1).toFixed(1);

// Verify caller isolation (`clone: true`): mutating caller 0 does not affect caller 1
results[0].value.roles.push('mutated');

console.log(`Without SingleFlight: ${unguardedQueries} DB queries in ${unguardedMs}ms`);
console.log(`With SingleFlight:    ${guardedQueries} DB query  in ${guardedMs}ms`);
console.log(`Coalesced callers:    ${results[0].coalescedCount} (shared=${results[0].shared})`);
console.log(`Caller 1 roles intact: ${JSON.stringify(results[1].value.roles)}`);
