// Migration: every document gets an edocId (EDOC-AE-XXXXXXXX). Idempotent: a document that has one is skipped.
// Batches are written without the model's validators, because only the new field is set.
import type { Model } from 'mongoose';
import { generateEdocId } from '../security/edocId.js';

export async function backfillEdocIds(documents: Model<unknown>, batchSize = 500): Promise<number> {
  const collection = documents.collection;
  let updated = 0;
  for (;;) {
    const batch = await collection
      .find({ edocId: { $exists: false } }, { projection: { _id: 1 } })
      .limit(batchSize)
      .toArray();
    if (batch.length === 0) return updated;
    const result = await collection.bulkWrite(
      batch.map((row) => ({
        updateOne: {
          filter: { _id: row._id, edocId: { $exists: false } },
          update: { $set: { edocId: generateEdocId() } },
        },
      })),
      { ordered: false },
    );
    updated += result.modifiedCount;
  }
}
