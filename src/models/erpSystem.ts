import { Schema, model, type InferSchemaType } from 'mongoose';

const erpSystemSchema = new Schema(
  {
    companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
      match: [/^[A-Za-z0-9._-]+$/, 'Use letters, digits, dot, dash or underscore'],
    },
    type: { type: String, enum: ['SAP', 'Oracle', 'Microsoft', 'Other'], default: 'Other' },
    // HMAC-SHA256(key, API_KEY_PEPPER). The plain key is shown once and never stored.
    keyHash: { type: String, required: true, match: [/^[a-f0-9]{64}$/, 'keyHash must be 64 hex characters'] },
    keyPrefix: { type: String, required: true, maxlength: 16 },
    status: { type: String, enum: ['active', 'revoked'], default: 'active' },
    // Documents from this system that pass every rule are queued for SAP DRC at once (no Submit click).
    autoSubmit: { type: Boolean, default: false },
    lastUsedAt: { type: Date },
    keyChangedAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    revokedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true, collection: 'erpSystems' },
);

erpSystemSchema.index({ keyHash: 1 }, { unique: true });
erpSystemSchema.index({ companyId: 1, name: 1 }, { unique: true });
erpSystemSchema.index({ companyId: 1, status: 1 });

export type ErpSystemDoc = InferSchemaType<typeof erpSystemSchema>;
export const ErpSystem = model('ErpSystem', erpSystemSchema);
