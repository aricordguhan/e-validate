// Test database: an in-memory MongoDB replica set (transactions need one). Each test file starts its own.
import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { connectDb, disconnectDb, syncIndexes } from '../../src/db.js';
import { parseKeyRing, type KeyRing } from '../../src/security/crypto.js';

export interface TestDb {
  uri: string;
  // Drops every collection and rebuilds the indexes. Models stay connected.
  reset: () => Promise<void>;
  stop: () => Promise<void>;
}

export async function startTestDb(): Promise<TestDb> {
  // launchTimeout: under load (a full run next to other work) mongod has taken more than the default 10 s to start.
  const repl = await MongoMemoryReplSet.create({
    instanceOpts: [{ launchTimeout: 45_000 }],
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  const uri = repl.getUri();
  await connectDb(uri);
  return {
    uri,
    reset: async () => {
      await mongoose.connection.db?.dropDatabase();
      await syncIndexes();
    },
    stop: async () => {
      await withTimeout(disconnectDb(), 8_000, 'disconnect');
      await stopReplSet(repl);
    },
  };
}

// Resolves or rejects within the limit; a timeout is reported with the step name.
export function withTimeout<T>(work: Promise<T>, ms: number, step: string): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      process.stderr.write(`[testDb] ${step} did not finish within ${ms} ms\n`);
      resolve(undefined);
    }, ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

// Stops the in-memory replica set. The library's graceful shutdown of mongod can take ~20 s after a file's
// tests (measured: matrix.test.ts, pushApi.test.ts, ingest.test.ts). The data is in memory and disposable, so
// when the graceful stop has not finished after a few seconds, the mongod processes are killed directly.
async function stopReplSet(repl: MongoMemoryReplSet): Promise<void> {
  let stopped = false;
  const graceful = repl.stop().then(() => {
    stopped = true;
  });
  await Promise.race([graceful, new Promise((resolve) => setTimeout(resolve, 4_000))]);
  if (stopped) return;
  let killed = false;
  for (const server of repl.servers) {
    // The library keeps the process handle in a private field (_instanceInfo); there is no public accessor.
    const pid = (server as unknown as { _instanceInfo?: { instance?: { mongodProcess?: { pid?: number } } } })
      ._instanceInfo?.instance?.mongodProcess?.pid;
    if (pid !== undefined) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
      killed = true;
    }
  }
  if (!killed) {
    await withTimeout(graceful, 15_000, 'stop MongoMemoryReplSet');
    return;
  }
  // The process is dead, which is all the tests need. The library's own promise may stay pending; it is
  // not awaited beyond a short grace period.
  await new Promise((resolve) => setTimeout(resolve, 500));
}

export function testKeyRing(): KeyRing {
  return parseKeyRing({
    currentVersion: 1,
    currentKeyBase64: randomBytes(32).toString('base64'),
    oldKeys: '',
  });
}

export const TEST_PEPPER = 'test-pepper-'.padEnd(40, 'x');

// Test fixtures are plain objects on purpose: many of them are deliberately invalid so that the
// model validators can be exercised. loose() hands them to Mongoose without type-level checks.
export function loose(value: unknown): never {
  return value as never;
}
