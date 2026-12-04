import { Schema, model, type InferSchemaType } from 'mongoose';
import { COMPANY_STATUSES, COUNTRIES } from '../shared/index.js';
import { EncryptedValueSchema, TRN_PATTERN, ENDPOINT_PATTERN } from './schemaParts.js';

const companySchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    trn: { type: String, required: true, match: [TRN_PATTERN, 'TRN must be exactly 15 digits'] },
    country: { type: String, required: true, enum: COUNTRIES, default: 'AE' },
    status: { type: String, enum: COMPANY_STATUSES, default: 'active' },
    peppolParticipantId: {
      type: String,
      required: true,
      match: [ENDPOINT_PATTERN, 'Participant ID must be 0235:<10-digit TIN>'],
    },
    drc: {
      baseUrl: { type: String, maxlength: 300 },
      tokenUrl: { type: String, maxlength: 300 },
      clientId: { type: EncryptedValueSchema },
      // Never returned by the API (only hasSecret). Not loaded unless asked for.
      clientSecret: { type: EncryptedValueSchema, select: false },
      autoSubmit: { type: Boolean, default: false },
    },
    suspendedAt: { type: Date },
    suspendedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true, collection: 'companies' },
);

// Name is unique regardless of letter case.
companySchema.index({ name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });
companySchema.index({ trn: 1 }, { unique: true });
companySchema.index({ peppolParticipantId: 1 }, { unique: true });
companySchema.index({ status: 1 });

companySchema.set('toJSON', {
  transform: (_doc, ret: Record<string, unknown>) => {
    const drc = ret.drc as Record<string, unknown> | undefined;
    if (drc) {
      delete drc.clientId;
      delete drc.clientSecret;
    }
    return ret;
  },
});

export type CompanyDoc = InferSchemaType<typeof companySchema>;
export const Company = model('Company', companySchema);
