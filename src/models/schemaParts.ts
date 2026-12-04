// Sub-schemas shared by several models. Money is Decimal128 (never a float).
import { Schema } from 'mongoose';
import {
  EMIRATES,
  VAT_CATEGORIES,
  VALIDATION_SEVERITIES,
  DELIVERY_STATUSES,
  TDD_STATUSES,
} from '../shared/index.js';

export const TRN_PATTERN = /^\d{15}$/;
export const ENDPOINT_PATTERN = /^0235:\d{10}$/;
export const CURRENCY_PATTERN = /^[A-Z]{3}$/;
export const ISO_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;

// 🔒 AES-256-GCM value: { v, iv, tag, data }. Encryption itself is done in the user/company services only.
export const EncryptedValueSchema = new Schema(
  {
    v: { type: Number, required: true, min: 1 },
    iv: { type: String, required: true },
    tag: { type: String, required: true },
    data: { type: String, required: true },
  },
  { _id: false },
);

const PARTY_LEGAL_ID_TYPES = ['TL', 'EID', 'PAS', 'CD'] as const;

// Seller or buyer. The seller TRN is required by the document model; the buyer TRN may be missing (B2C).
// A VALIDATION_FAILED document may hold a TRN or endpoint that the rules flagged (so it can be fixed).
// Any document that can be submitted (READY and later) must hold valid values, so the database checks then.
function parentStatus(subdoc: unknown): string | undefined {
  const owner = (subdoc as { ownerDocument?: () => { get?: (path: string) => unknown } }).ownerDocument?.();
  const status = owner?.get?.('status');
  return typeof status === 'string' ? status : undefined;
}

function checkedWhenSubmittable(pattern: RegExp, message: string) {
  return {
    validator(this: unknown, value: unknown): boolean {
      if (value === undefined || value === null || value === '') return true;
      if (parentStatus(this) === 'VALIDATION_FAILED') return true;
      return typeof value === 'string' && pattern.test(value);
    },
    message,
  };
}

// Seller or buyer. The seller TRN is required by the document model; the buyer TRN may be missing (B2C).
export function partySchema(options: { trnRequired: boolean }): Schema {
  return new Schema(
    {
      name: { type: String, required: true, trim: true, maxlength: 200 },
      trn: {
        type: String,
        required: options.trnRequired,
        validate: checkedWhenSubmittable(TRN_PATTERN, 'TRN must be exactly 15 digits'),
      },
      endpointId: {
        type: String,
        validate: checkedWhenSubmittable(ENDPOINT_PATTERN, 'Endpoint ID must be 0235:<10-digit TIN>'),
      },
      legalId: { type: String, maxlength: 50 },
      legalIdType: { type: String, enum: PARTY_LEGAL_ID_TYPES },
      legalAuthority: { type: String, maxlength: 50 },
      address: {
        street: { type: String, maxlength: 200 },
        city: { type: String, maxlength: 100 },
        postalZone: { type: String, maxlength: 20 },
        countryCode: { type: String, match: [/^[A-Z]{2}$/, 'Country code must be 2 letters'] },
      },
      emirate: { type: String, enum: EMIRATES },
    },
    { _id: false },
  );
}

export const LineSchema = new Schema(
  {
    lineNo: { type: Number, required: true, min: 1, validate: Number.isInteger },
    description: { type: String, required: true, maxlength: 500 },
    quantity: { type: Number, required: true, min: 0 },
    unitCode: { type: String, required: true, uppercase: true, maxlength: 10 },
    unitPrice: { type: Schema.Types.Decimal128, required: true },
    vatCategory: { type: String, required: true, enum: VAT_CATEGORIES },
    vatRate: { type: Number, required: true, min: 0, max: 100 },
    commodityCode: { type: String, maxlength: 20 },
    discount: { type: Schema.Types.Decimal128 },
    itemCode: { type: String, maxlength: 50 },
    isService: { type: Boolean },
    lineTaxAmount: { type: Schema.Types.Decimal128 },
    lineNet: { type: Schema.Types.Decimal128, required: true },
  },
  { _id: false },
);

const VatBreakdownSchema = new Schema(
  {
    category: { type: String, required: true, enum: VAT_CATEGORIES },
    rate: { type: Number, required: true, min: 0, max: 100 },
    taxable: { type: Schema.Types.Decimal128, required: true },
    tax: { type: Schema.Types.Decimal128, required: true },
  },
  { _id: false },
);

export const TotalsSchema = new Schema(
  {
    lineExtension: { type: Schema.Types.Decimal128, required: true },
    taxExclusive: { type: Schema.Types.Decimal128, required: true },
    vatTotal: { type: Schema.Types.Decimal128, required: true },
    taxInclusive: { type: Schema.Types.Decimal128, required: true },
    payable: { type: Schema.Types.Decimal128, required: true },
    vatBreakdown: { type: [VatBreakdownSchema], default: [] },
  },
  { _id: false },
);

// A rule finding. fix is an optional one-click suggestion (phase 6).
export const ValidationIssueSchema = new Schema(
  {
    ruleId: { type: String, required: true, maxlength: 60 },
    severity: { type: String, required: true, enum: VALIDATION_SEVERITIES },
    path: { type: String, maxlength: 200 },
    message: { type: String, required: true, maxlength: 500 },
    fix: {
      id: { type: String, maxlength: 60 },
      label: { type: String, maxlength: 200 },
      patch: { type: Schema.Types.Mixed },
    },
  },
  { _id: false },
);

// Worker bookkeeping (phase 7).
export const SubmissionSchema = new Schema(
  {
    attempts: { type: Number, default: 0, min: 0 },
    nextAttemptAt: { type: Date },
    lockedUntil: { type: Date },
    lastError: { type: String, maxlength: 1000 },
    submittedAt: { type: Date },
    drcMessageId: { type: String, maxlength: 100 },
  },
  { _id: false },
);

export const DeliverySchema = new Schema(
  {
    status: { type: String, enum: DELIVERY_STATUSES, default: 'pending' },
    at: { type: Date },
    pushId: { type: Schema.Types.ObjectId, ref: 'DrcPush' },
  },
  { _id: false },
);

export const TddSchema = new Schema(
  {
    status: { type: String, enum: TDD_STATUSES, default: 'pending' },
    at: { type: Date },
    pushId: { type: Schema.Types.ObjectId, ref: 'DrcPush' },
  },
  { _id: false },
);

export const AuthorityResponseSchema = new Schema(
  {
    responseCode: { type: String, maxlength: 30 },
    issues: {
      type: [
        {
          code: { type: String, maxlength: 60 },
          text: { type: String, maxlength: 1000 },
          // The XPath location the authority gave (cac:LineReference/cbc:LineID), when it gave one.
          path: { type: String, maxlength: 200 },
        },
      ],
      default: [],
    },
    pushId: { type: Schema.Types.ObjectId, ref: 'DrcPush' },
    at: { type: Date },
  },
  { _id: false },
);

export const AttachmentSchema = new Schema(
  {
    fileName: { type: String, required: true, maxlength: 255 },
    mimeType: {
      type: String,
      required: true,
      enum: [
        'application/pdf',
        'image/png',
        'image/jpeg',
        'text/csv',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ],
    },
    size: { type: Number, required: true, min: 1, max: 10 * 1024 * 1024 },
    sha256: { type: String, required: true, match: [/^[a-f0-9]{64}$/, 'sha256 must be 64 hex characters'] },
    storageId: { type: Schema.Types.ObjectId, required: true },
    uploadedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    at: { type: Date, default: () => new Date() },
  },
  { _id: true },
);

export function objectIdRef(model: string, required = false) {
  return { type: Schema.Types.ObjectId, ref: model, required, default: required ? undefined : null };
}
