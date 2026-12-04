import { BatchFlight } from 'flight-shield';

const fakeDatabase = new Map([
  [1, { id: 1, name: 'Grace Hopper' }],
  [2, { id: 2, name: 'Barbara Liskov' }],
  [3, { id: 3, name: 'Donald Knuth' }],
]);

let batchQueries = 0;

const userLoader = new BatchFlight(
  async (ids, signal) => {
    batchQueries += 1;
    console.log(`Executing single batch query #${batchQueries} for unique IDs:`, ids);
    if (signal.aborted) {
      throw signal.reason;
    }

    // Returning a Map safely handles missing keys without shifting array indices
    const rows = new Map();
    for (const id of ids) {
      const user = fakeDatabase.get(id);
      if (user !== undefined) {
        rows.set(id, user);
      }
    }
    return rows;
  },
  { maxBatchSize: 50, maxWindowMs: 10, timeoutMs: 1_000 },
);

// Uncoordinated calls across independent handlers (including duplicates and a missing ID 999)
const results = await userLoader.loadMany([1, 2, 1, 3, 999, 2]);

console.log('\nBatch results:');
results.forEach((entry, index) => {
  if (entry instanceof Error) {
    console.log(`  [${index}] Missing/Error -> ${entry.message}`);
  } else {
    console.log(`  [${index}] User -> ${entry.name}`);
  }
});
