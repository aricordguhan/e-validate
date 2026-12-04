import { Schema, model, type InferSchemaType } from 'mongoose';
import { DRC_PUSH_KINDS, DRC_PUSH_PROCESSING } from '../shared/index.js';
import { EncryptedValueSchema } from './schemaParts.js';

const drcPushSchema = new Schema(
  {
    // null when no company matched the participant ID: visible to superadmins only.
    companyId: { type: Schema.Types.ObjectId, ref: 'Company', default: null },
    ownerId: { type: Schema.Types.ObjectId, default: null },
    sha256: { type: String, required: true, match: [/^[a-f0-9]{64}$/, 'sha256 must be 64 hex characters'] },
    // Full SOAP body, kept as evidence: AES-256-GCM with the user-data key ring (security/crypto.ts).
    // Not loaded unless asked for. Written by services/drcPushBody.ts only.
    rawBodyEnc: { type: EncryptedValueSchema, required: true, select: false },
    // Size of the body before encryption, for the document's message list.
    bodyBytes: { type: Number, min: 0 },
    systemId: { type: String, maxlength: 60 },
    action: { type: String, maxlength: 60 },
    documentType: { type: String, maxlength: 60 },
    kind: { type: String, enum: DRC_PUSH_KINDS, default: 'unknown' },
    participantId: { type: String, maxlength: 60 },
    // mls only: who sent it (the FTA, or the buyer's access point).
    sender: { type: String, enum: ['fta', 'buyer', null], default: null },
    documentId: { type: Schema.Types.ObjectId, ref: 'Document', default: null },
    incomingDocumentId: { type: Schema.Types.ObjectId, ref: 'IncomingDocument', default: null },
    processing: {
      status: { type: String, enum: DRC_PUSH_PROCESSING, default: 'processed' },
      error: { type: String, maxlength: 1000 },
    },
    receivedAt: { type: Date, required: true, default: () => new Date() },
  },
  { collection: 'drcPushes' },
);

// Dedupe: the same body is stored once.
drcPushSchema.index({ sha256: 1 }, { unique: true });
drcPushSchema.index({ companyId: 1, receivedAt: -1 });
drcPushSchema.index({ documentId: 1, receivedAt: 1 });
drcPushSchema.index({ 'processing.status': 1 });

export type DrcPushDoc = InferSchemaType<typeof drcPushSchema>;
export const DrcPush = model('DrcPush', drcPushSchema);
