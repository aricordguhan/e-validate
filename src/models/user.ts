import { Schema, model, type InferSchemaType } from 'mongoose';
import { ROLES, USER_STATUSES } from '../shared/index.js';
import { EncryptedValueSchema } from './schemaParts.js';

const userSchema = new Schema(
  {
    role: { type: String, required: true, enum: ROLES },
    // Only superadmin users have no company. The pre-validate hook below enforces both directions.
    companyId: { type: Schema.Types.ObjectId, ref: 'Company', default: null },
    // HMAC-SHA256(lowercase(email), EMAIL_HASH_PEPPER): the login lookup. The email itself is encrypted.
    emailHash: {
      type: String,
      required: true,
      match: [/^[a-f0-9]{64}$/, 'emailHash must be 64 hex characters'],
    },
    email: { type: EncryptedValueSchema, required: true },
    fullName: { type: EncryptedValueSchema, required: true },
    phone: { type: EncryptedValueSchema, default: undefined },
    passwordHash: { type: String, required: true, select: false },
    status: { type: String, enum: USER_STATUSES, default: 'active' },
    tokenVersion: { type: Number, default: 0, min: 0 },
    mustChangePassword: { type: Boolean, default: false },
    lastLoginAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true, collection: 'users' },
);

userSchema.index({ emailHash: 1 }, { unique: true });
userSchema.index({ companyId: 1, role: 1, status: 1 });

userSchema.pre('validate', function () {
  if (this.role === 'superadmin' && this.companyId) {
    this.invalidate('companyId', 'A superadmin must not belong to a company.');
  }
  if (this.role !== 'superadmin' && !this.companyId) {
    this.invalidate('companyId', 'Every user except a superadmin needs a company.');
  }
});

// Never send hashes or encrypted personal data out of the model. The user service decrypts when allowed.
userSchema.set('toJSON', {
  transform: (_doc, ret: Record<string, unknown>) => {
    delete ret.passwordHash;
    delete ret.emailHash;
    delete ret.email;
    delete ret.fullName;
    delete ret.phone;
    return ret;
  },
});

export type UserDoc = InferSchemaType<typeof userSchema>;
export const User = model('User', userSchema);
