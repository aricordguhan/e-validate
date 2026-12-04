// Migration: batches.errors was renamed to batches.validationErrors ("errors" is a reserved Mongoose path).
// Idempotent: a document that already has validationErrors keeps it, and a stray errors field is removed.
import type { Model } from 'mongoose';

export interface MigrationResult {
  renamed: number;
  removed: number;
}

export async function renameBatchErrors(batches: Model<unknown>): Promise<MigrationResult> {
  const collection = batches.collection;
  const renamed = await collection.updateMany(
    { errors: { $exists: true }, validationErrors: { $exists: false } },
    { $rename: { errors: 'validationErrors' } },
  );
  const removed = await collection.updateMany({ errors: { $exists: true } }, { $unset: { errors: '' } });
  return { renamed: renamed.modifiedCount, removed: removed.modifiedCount };
}
