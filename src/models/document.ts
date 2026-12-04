import { Schema, model, type InferSchemaType } from 'mongoose';
import { COUNTRIES, DOC_TYPES, DOCUMENT_STATUSES, FTA_VERDICTS, OWNER_TYPES } from '../shared/index.js';
import { EDOC_ID_PATTERN, generateEdocId } from '../security/edocId.js';
import {
  AttachmentSchema,
  AuthorityResponseSchema,
  CURRENCY_PATTERN,
  DeliverySchema,
  ISO_TIME_PATTERN,
  LineSchema,
  partySchema,
  SubmissionSchema,
  TddSchema,
  TotalsSchema,
  ValidationIssueSchema,
} from './schemaParts.js';

const documentSchema = new Schema(
  {
    companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
    // The uploading user, or the ERP system for API documents.
    ownerId: { type: Schema.Types.ObjectId, required: true },
    ownerType: { type: String, enum: OWNER_TYPES, required: true },
    country: { type: String, enum: COUNTRIES, required: true, default: 'AE' },
    docType: { type: String, enum: DOC_TYPES, required: true },
    docNumber: { type: String, required: true, trim: true, maxlength: 64 },
    // cbc:UUID. Never omitted (DRC rejects with ibr-193-ae). Deterministic when DRC_UUID_MODE=hash.
    uuid: { type: String, required: true, maxlength: 64 },
    // The eDocument ID shown in the Cockpit. Generated on save; existing rows get one from the migration.
    edocId: { type: String, match: [EDOC_ID_PATTERN, 'edocId must look like EDOC-AE-XXXXXXXX'] },
    issueDate: { type: Date, required: true },
    issueTime: { type: String, match: [ISO_TIME_PATTERN, 'Time must be HH:MM:SS'] },
    dueDate: { type: Date },
    currency: {
      type: String,
      default: 'AED',
      match: [CURRENCY_PATTERN, 'Currency must be an ISO 4217 code'],
    },
    seller: { type: partySchema({ trnRequired: true }), required: true },
    buyer: { type: partySchema({ trnRequired: false }), required: true },
    paymentMeans: {
      code: { type: String, maxlength: 4 },
      iban: { type: String, maxlength: 34 },
      bic: { type: String, maxlength: 11 },
      terms: { type: String, maxlength: 300 },
    },
    // Old 53-column template fields. Stored as given; checked by the validation rules.
    transactionType: { type: String, maxlength: 8, match: [/^\d{8}$/, 'Transaction type must be 8 digits'] },
    customizationId: { type: String, maxlength: 200 },
    profileId: { type: String, maxlength: 200 },
    taxCurrency: { type: String, match: [CURRENCY_PATTERN, 'Tax currency must be an ISO 4217 code'] },
    taxAmountInTaxCurrency: { type: Schema.Types.Decimal128 },
    declaredTotals: {
      net: { type: Schema.Types.Decimal128 },
      tax: { type: Schema.Types.Decimal128 },
      gross: { type: Schema.Types.Decimal128 },
      payable: { type: Schema.Types.Decimal128 },
    },
    // True when the upload had the seller address or legal ID columns: a missing value is then an error, not a warning.
    partyDetailsRequired: { type: Boolean, default: false },
    lines: { type: [LineSchema], default: [] },
    totals: { type: TotalsSchema },
    referencedInvoice: {
      docNumber: { type: String, maxlength: 64 },
      issueDate: { type: Date },
    },
    status: { type: String, enum: DOCUMENT_STATUSES, required: true, default: 'VALIDATION_FAILED' },
    sourceSystem: { type: String, required: true, maxlength: 80 },
    batchId: { type: Schema.Types.ObjectId, ref: 'Batch', default: null },
    validation: { type: [ValidationIssueSchema], default: [] },
    // Heavy XML: only the XML tab and the worker load it.
    payloadXml: { type: String, select: false },
    submission: { type: SubmissionSchema, default: () => ({}) },
    delivery: { type: DeliverySchema, default: () => ({}) },
    tdd: { type: TddSchema, default: () => ({}) },
    authorityResponse: { type: AuthorityResponseSchema, default: undefined },
    ftaVerdict: { type: String, enum: [...FTA_VERDICTS, null], default: null },
    // Set when the FTA verdict arrives. Any write after this returns 409.
    lockedAt: { type: Date },
    attachments: { type: [AttachmentSchema], default: [] },
    discardedAt: { type: Date },
    discardedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true, collection: 'documents' },
);

// Duplicate rule: same company, country, seller TRN, type and number.
documentSchema.index(
  { companyId: 1, country: 1, 'seller.trn': 1, docType: 1, docNumber: 1 },
  { unique: true },
);
documentSchema.index({ uuid: 1 }, { unique: true });
// Partial, so rows that the backfill has not reached yet do not collide on a missing value.
documentSchema.index({ edocId: 1 }, { unique: true, partialFilterExpression: { edocId: { $exists: true } } });
documentSchema.index({ companyId: 1, status: 1, createdAt: -1 });
documentSchema.index({ companyId: 1, ownerId: 1, createdAt: -1 });
documentSchema.index({ companyId: 1, sourceSystem: 1, createdAt: -1 });
documentSchema.index({ companyId: 1, batchId: 1 });
documentSchema.index({ companyId: 1, docNumber: 1 });
documentSchema.index({ companyId: 1, 'buyer.trn': 1 });
// Worker: only QUEUED documents are picked up (open question Q1).
documentSchema.index(
  { status: 1, 'submission.nextAttemptAt': 1 },
  { partialFilterExpression: { status: 'QUEUED' } },
);

documentSchema.pre('validate', function () {
  if (!this.edocId) this.edocId = generateEdocId();
  if (this.ownerType === 'erp' && this.batchId) {
    this.invalidate('batchId', 'ERP documents do not belong to an upload batch.');
  }
});

export type DocumentDoc = InferSchemaType<typeof documentSchema>;
export const Document = model('Document', documentSchema);
