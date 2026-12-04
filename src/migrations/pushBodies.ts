// Migration: stored SAP DRC bodies were plain text (drcPushes.rawBody). Each one is encrypted into rawBodyEnc,
// its size is kept in bodyBytes, and the plain field is removed. Idempotent: a row without rawBody is skipped.
// Written through the collection, so the model's new schema does not get in the way of the old field.
import type { Model } from 'mongoose';
import { sealPushBody } from '../services/drcPushBody.js';
import type { KeyRing } from '../security/crypto.js';

export async function encryptLegacyPushBodies(
  pushes: Model<unknown>,
  keys: KeyRing,
  batchSize = 200,
): Promise<number> {
  const collection = pushes.collection;
  let updated = 0;
  for (;;) {
    const batch = await collection
      .find({ rawBody: { $type: 'string' } }, { projection: { _id: 1, rawBody: 1 } })
      .limit(batchSize)
      .toArray();
    if (batch.length === 0) return updated;
    const result = await collection.bulkWrite(
      batch.map((row) => {
        const sealed = sealPushBody(String(row.rawBody), keys);
        return {
          updateOne: {
            filter: { _id: row._id, rawBody: { $type: 'string' } },
            update: { $set: { rawBodyEnc: sealed.enc, bodyBytes: sealed.bytes }, $unset: { rawBody: '' } },
          },
        };
      }),
      { ordered: false },
    );
    updated += result.modifiedCount;
  }
}
