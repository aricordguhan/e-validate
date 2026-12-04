// Migration: batches.errors becomes batches.validationErrors. Existing documents keep their values; running it
// twice changes nothing; the schema no longer has the reserved "errors" path.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { Batch } from '../src/models/index.js';
import { renameBatchErrors } from '../src/migrations/batchErrors.js';
import { startTestDb, type TestDb } from './helpers/testDb.js';

let db: TestDb;

beforeAll(async () => {
  db = await startTestDb();
});
afterAll(() => db.stop());
beforeEach(async () => {
  await db.reset();
});

const base = {
  companyId: new mongoose.Types.ObjectId(),
  ownerId: new mongoose.Types.ObjectId(),
  ownerType: 'user',
  fileName: 'old.csv',
  fileSize: 10,
  sha256: 'a'.repeat(64),
  format: 'csv',
  counts: { total: 1, ready: 0, failed: 1, replaced: 0, duplicates: 0 },
  status: 'imported',
} as const;

describe('batches: errors -> validationErrors', () => {
  it('renames the stored field, keeps its values, and is safe to run twice', async () => {
    const legacy = await Batch.collection.insertOne({
      ...base,
      errors: [
        { sheet: 'Invoices', row: 3, column: 'issueDate', value: '2026-13-01', fix: 'Use YYYY-MM-DD.' },
      ],
    });

    const first = await renameBatchErrors(Batch);
    expect(first).toEqual({ renamed: 1, removed: 0 });

    const raw = await Batch.collection.findOne({ _id: legacy.insertedId });
    expect(raw).not.toHaveProperty('errors');
    expect(raw?.validationErrors).toEqual([
      { sheet: 'Invoices', row: 3, column: 'issueDate', value: '2026-13-01', fix: 'Use YYYY-MM-DD.' },
    ]);

    const second = await renameBatchErrors(Batch);
    expect(second).toEqual({ renamed: 0, removed: 0 });
  });

  it('a document that already has validationErrors keeps them and loses the stray errors field', async () => {
    const both = await Batch.collection.insertOne({
      ...base,
      errors: [{ message: 'old' }],
      validationErrors: [{ message: 'new' }],
    });

    const result = await renameBatchErrors(Batch);
    expect(result).toEqual({ renamed: 0, removed: 1 });

    const raw = await Batch.collection.findOne({ _id: both.insertedId });
    expect(raw).not.toHaveProperty('errors');
    expect(raw?.validationErrors).toEqual([{ message: 'new' }]);
  });

  it('new batches are created with validationErrors and no reserved errors path', async () => {
    const batch = await Batch.create({ ...base, status: 'imported' });
    expect(batch.toObject()).toHaveProperty('validationErrors', []);
    expect(Batch.schema.path('errors')).toBeUndefined();
  });
});
