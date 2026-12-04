import { Schema, model, type InferSchemaType } from 'mongoose';

const refreshTokenSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    companyId: { type: Schema.Types.ObjectId, ref: 'Company', default: null },
    // SHA-256 of the token. The token itself is never stored.
    tokenHash: {
      type: String,
      required: true,
      match: [/^[a-f0-9]{64}$/, 'tokenHash must be 64 hex characters'],
    },
    // One family per login. Rotation stays inside the family; reuse revokes the whole family.
    familyId: { type: String, required: true, maxlength: 64 },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date },
    replacedByHash: { type: String, match: [/^[a-f0-9]{64}$/, 'replacedByHash must be 64 hex characters'] },
    ip: { type: String, maxlength: 64 },
    userAgent: { type: String, maxlength: 300 },
    createdAt: { type: Date, default: () => new Date() },
  },
  { collection: 'refreshTokens' },
);

refreshTokenSchema.index({ tokenHash: 1 }, { unique: true });
refreshTokenSchema.index({ companyId: 1, userId: 1, revokedAt: 1 });
// TTL: MongoDB deletes the record at expiresAt.
refreshTokenSchema.index({ familyId: 1, revokedAt: 1 });
refreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type RefreshTokenDoc = InferSchemaType<typeof refreshTokenSchema>;
export const RefreshToken = model('RefreshToken', refreshTokenSchema);
