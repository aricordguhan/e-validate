// MongoDB connection, index sync and the transaction helper used by batch ingest and seeding.
// Transactions need a replica set (see PLAN.md Q5).
import mongoose, { type ClientSession } from 'mongoose';
import {
  AuditLog,
  Batch,
  Company,
  Document,
  DrcPush,
  ErpSystem,
  IncomingDocument,
  RefreshToken,
  User,
} from './models/index.js';

export const MODELS = [
  Company,
  User,
  RefreshToken,
  ErpSystem,
  Document,
  Batch,
  DrcPush,
  IncomingDocument,
  AuditLog,
] as const;

export async function connectDb(uri: string): Promise<typeof mongoose> {
  await mongoose.connect(uri);
  await syncIndexes();
  return mongoose;
}

export async function disconnectDb(): Promise<void> {
  await mongoose.disconnect();
}

// Builds every index declared in the models (unique indexes, the TTL index, partial indexes).
export async function syncIndexes(): Promise<void> {
  await Promise.all(MODELS.map((model) => model.createIndexes()));
}

// Runs fn inside one transaction (all or nothing). Used for batch ingest and company creation.
export async function withTransaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
  const session = await mongoose.startSession();
  try {
    let result: T | undefined;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    // T may be void; the callback sets result only when it returns a value.
    return result as T;
  } finally {
    await session.endSession();
  }
}
