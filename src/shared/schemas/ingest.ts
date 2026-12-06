// Invoice input accepted by the JSON API and produced by the CSV and UBL XML importers.
// Unknown fields are rejected (strict). Money may be a number or a numeric string (CSV gives strings).
import { z } from 'zod';
import { DOC_TYPES, EMIRATES, VAT_CATEGORIES } from '../enums.js';

const upper = (value: unknown): unknown => (typeof value === 'string' ? value.trim().toUpperCase() : value);
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD');
const IsoTime = z.string().regex(/^\d{2}:\d{2}:\d{2}$/, 'must be HH:MM:SS');
// The text form is capped at 40 characters first, so the pattern below only ever runs on a short input.
const Money = z.union([
  z.number().finite(),
  z
    .string()
    .max(40)
    // eslint-disable-next-line security/detect-unsafe-regex -- input capped at 40 characters above
    .regex(/^-?\d+(\.\d+)?$/, 'must be a number'),
]);
const Text = (max: number) => z.string().trim().min(1).max(max);

export const AddressSchema = z.strictObject({
  street: Text(200).optional(),
  city: Text(100).optional(),
  postalZone: Text(20).optional(),
  countryCode: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{2}$/)
    .optional(),
});

export const PartySchema = z.strictObject({
  name: Text(200),
  trn: z.string().trim().optional(),
  endpointId: z.string().trim().optional(),
  legalId: Text(50).optional(),
  legalIdType: z.preprocess(upper, z.enum(['TL', 'EID', 'PAS', 'CD'])).optional(),
  legalAuthority: Text(50).optional(),
  emirate: z.preprocess(upper, z.enum(EMIRATES)).optional(),
  address: AddressSchema.optional(),
});

export const InvoiceLineSchema = z.strictObject({
  description: Text(500),
  quantity: Money,
  unitCode: z.preprocess(upper, Text(10)).optional(),
  unitPrice: Money,
  vatCategory: z.preprocess(upper, z.enum(VAT_CATEGORIES)),
  vatRate: Money,
  commodityCode: Text(20).optional(),
  // Old 53-column template: discount is taken off the line amount (quantity x unit price).
  discount: Money.optional(),
  itemCode: Text(50).optional(),
  isService: z.boolean().optional(),
  lineTaxAmount: Money.optional(),
});

export const InvoiceInputSchema = z.strictObject({
  docType: z.enum(DOC_TYPES),
  docNumber: Text(64),
  issueDate: IsoDate,
  issueTime: IsoTime.optional(),
  dueDate: IsoDate.optional(),
  currency: z
    .preprocess(upper, z.string().regex(/^[A-Z]{3}$/, 'must be a 3-letter currency code'))
    .optional(),
  seller: PartySchema,
  buyer: PartySchema,
  paymentMeans: z
    .strictObject({
      code: z
        .string()
        .trim()
        .regex(/^\d{2,3}$/)
        .optional(),
      iban: z.string().trim().max(34).optional(),
      bic: z
        .preprocess(
          upper,
          z
            .string()
            .max(11)
            // eslint-disable-next-line security/detect-unsafe-regex -- input capped at 11 characters above
            .regex(/^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/, 'must be a BIC (8 or 11 characters)'),
        )
        .optional(),
      terms: Text(300).optional(),
    })
    .optional(),
  referencedInvoice: z
    .strictObject({
      docNumber: Text(64),
      issueDate: IsoDate.optional(),
    })
    .optional(),
  // Old 53-column template: stored and checked against the calculated totals (see validation/rules.ts).
  transactionType: z
    .string()
    .trim()
    .regex(/^\d{8}$/, 'must be 8 digits')
    .optional(),
  customizationId: Text(200).optional(),
  profileId: Text(200).optional(),
  taxCurrency: z
    .preprocess(upper, z.string().regex(/^[A-Z]{3}$/, 'must be a 3-letter currency code'))
    .optional(),
  taxAmountInTaxCurrency: Money.optional(),
  declaredTotals: z.strictObject({ net: Money, tax: Money, gross: Money, payable: Money }).optional(),
  lines: z.array(InvoiceLineSchema).min(1).max(500),
});
export type InvoiceInput = z.infer<typeof InvoiceInputSchema>;

// ERP API body: one invoice, an array of invoices, or { documents: [...] }. At most 100 per request.
export const MAX_ERP_INVOICES = 100;
export const MAX_FILE_INVOICES = 5000;

// Optional fields sent with a file upload (multipart form field or query string).
// sourceSystem names the system the file came from; without it the source is "upload:<format>".
export const SourceSystemSchema = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[A-Za-z0-9._-]+$/, 'may use letters, digits, dot, dash and underscore only');
export const IngestUploadBodySchema = z.object({
  sourceSystem: z.preprocess((value) => (value === '' ? undefined : value), SourceSystemSchema.optional()),
});
export type IngestUploadBody = z.infer<typeof IngestUploadBodySchema>;
