import { Schema, model, type InferSchemaType } from 'mongoose';
import { BATCH_STATUSES, INGEST_FORMATS } from '../shared/index.js';

// Max 500 entries (enforced by the ingest service, phase 5): the original file is not kept.
const batchSchema = new Schema(
  {
    companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    ownerType: { type: String, enum: ['user'], default: 'user' },
    fileName: { type: String, required: true, maxlength: 255 },
    fileSize: { type: Number, required: true, min: 0 },
    sha256: { type: String, required: true, match: [/^[a-f0-9]{64}$/, 'sha256 must be 64 hex characters'] },
    format: { type: String, enum: INGEST_FORMATS, required: true },
    // The system the file came from (upload form field), else "upload:<format>". Older batches have none.
    sourceSystem: { type: String, maxlength: 60 },
    counts: {
      total: { type: Number, default: 0, min: 0 },
      ready: { type: Number, default: 0, min: 0 },
      failed: { type: Number, default: 0, min: 0 },
      replaced: { type: Number, default: 0, min: 0 },
      duplicates: { type: Number, default: 0, min: 0 },
    },
    status: { type: String, enum: BATCH_STATUSES, required: true },
    // Named validationErrors: "errors" is a reserved Mongoose path. Existing documents are renamed by
    // migrations/batchErrors.ts (npm run db:migrate).
    validationErrors: {
      type: [
        {
          sheet: { type: String, maxlength: 60 },
          row: { type: Number, min: 0 },
          column: { type: String, maxlength: 60 },
          value: { type: String, maxlength: 200 },
          fix: { type: String, maxlength: 300 },
        },
      ],
      default: [],
    },
  },
  { timestamps: true, collection: 'batches' },
);

batchSchema.index({ companyId: 1, ownerId: 1, createdAt: -1 });
batchSchema.index({ companyId: 1, createdAt: -1 });

export type BatchDoc = InferSchemaType<typeof batchSchema>;
export const Batch = model('Batch', batchSchema);
