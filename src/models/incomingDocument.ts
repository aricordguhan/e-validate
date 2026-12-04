import { Schema, model, type InferSchemaType } from 'mongoose';
import { DOC_TYPES, INCOMING_STATUSES } from '../shared/index.js';
import { CURRENCY_PATTERN, partySchema, TotalsSchema } from './schemaParts.js';

// Supplier invoices received through DRC (CREATE/Invoice). Never submitted by this app.
// No ownerId: visible to the company's admins and controllers only.
const incomingDocumentSchema = new Schema(
  {
    companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
    drcPushId: { type: Schema.Types.ObjectId, ref: 'DrcPush', default: null },
    uuid: { type: String, required: true, maxlength: 64 },
    docType: { type: String, enum: DOC_TYPES, required: true },
    docNumber: { type: String, required: true, maxlength: 64 },
    issueDate: { type: Date, required: true },
    currency: {
      type: String,
      default: 'AED',
      match: [CURRENCY_PATTERN, 'Currency must be an ISO 4217 code'],
    },
    seller: { type: partySchema({ trnRequired: true }), required: true },
    buyer: { type: partySchema({ trnRequired: false }), required: true },
    totals: { type: TotalsSchema },
    payloadXml: { type: String, select: false },
    status: { type: String, enum: INCOMING_STATUSES, default: 'received' },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date },
    receivedAt: { type: Date, required: true, default: () => new Date() },
  },
  { timestamps: true, collection: 'incomingDocuments' },
);

incomingDocumentSchema.index({ companyId: 1, receivedAt: -1 });
incomingDocumentSchema.index({ companyId: 1, 'seller.trn': 1, docType: 1, docNumber: 1 }, { unique: true });
incomingDocumentSchema.index({ uuid: 1 });

export type IncomingDocumentDoc = InferSchemaType<typeof incomingDocumentSchema>;
export const IncomingDocument = model('IncomingDocument', incomingDocumentSchema);
