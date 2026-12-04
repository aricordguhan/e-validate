// Runs the pending data migrations against MONGODB_URI (npm run db:migrate). Each migration is idempotent.
import { connectDb, disconnectDb } from '../db.js';
import { loadConfig } from '../config.js';
import { Batch, Document, DrcPush } from '../models/index.js';
import { renameBatchErrors } from '../migrations/batchErrors.js';
import { backfillEdocIds } from '../migrations/edocIds.js';
import { encryptLegacyPushBodies } from '../migrations/pushBodies.js';

async function main(): Promise<void> {
  const config = loadConfig();
  await connectDb(config.MONGODB_URI);
  try {
    const batches = await renameBatchErrors(Batch);
    process.stdout.write(
      `batches: renamed errors -> validationErrors in ${batches.renamed}, removed stray errors in ${batches.removed}\n`,
    );
    const edocIds = await backfillEdocIds(Document);
    process.stdout.write(`documents: edocId set on ${edocIds}\n`);
    const bodies = await encryptLegacyPushBodies(DrcPush, config.userDataKeys);
    process.stdout.write(`drc pushes: body encrypted on ${bodies}\n`);
  } finally {
    await disconnectDb();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`Migration failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
