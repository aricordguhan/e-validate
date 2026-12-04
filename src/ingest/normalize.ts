// Normalization: trim text, upper-case codes, parse dates, compute line and document totals in whole cents
// (no floating-point money). Structural problems that would stop a document from being saved are reported here.
import type { InvoiceInput } from '../shared/index.js';
import type { IngestIssue } from './types.js';

export type NormalizedParty = {
  name: string;
  trn?: string;
  endpointId?: string;
  legalId?: string;
  legalIdType?: 'TL' | 'EID' | 'PAS' | 'CD';
  legalAuthority?: string;
  emirate?: 'AUH' | 'DXB' | 'SHJ' | 'AJM' | 'UAQ' | 'RAK' | 'FUJ';
  address?: { street?: string; city?: string; postalZone?: string; countryCode?: string };
};

export type NormalizedLine = {
  lineNo: number;
  description: string;
  quantity: number;
  unitCode: string;
  unitPrice: string;
  vatCategory: 'S' | 'Z' | 'E';
  vatRate: number;
  commodityCode?: string;
  // Old template: discount off the line amount (quantity x unit price), and the declared line VAT.
  discount?: string;
  itemCode?: string;
  isService?: boolean;
  lineTaxAmount?: string;
  lineNet: string;
};

export type NormalizedInvoice = {
  docType: 'invoice' | 'creditNote';
  docNumber: string;
  issueDate: Date;
  issueTime?: string;
  dueDate?: Date;
  currency: string;
  seller: NormalizedParty;
  buyer: NormalizedParty;
  paymentMeans?: { code?: string; iban?: string; terms?: string };
  referencedInvoice?: { docNumber: string; issueDate?: Date };
  transactionType?: string;
  customizationId?: string;
  profileId?: string;
  taxCurrency?: string;
  taxAmountInTaxCurrency?: string;
  declaredTotals?: { net: string; tax: string; gross: string; payable: string };
  lines: NormalizedLine[];
  totals: {
    lineExtension: string;
    taxExclusive: string;
    vatTotal: string;
    taxInclusive: string;
    payable: string;
    vatBreakdown: { category: 'S' | 'Z' | 'E'; rate: number; taxable: string; tax: string }[];
  };
};

// Default unit when the source gives none (EA = each).
export const DEFAULT_UNIT_CODE = 'EA';

export function toCents(value: number): number {
  return Math.round(value * 100);
}

export function centsText(cents: number): string {
  return (cents / 100).toFixed(2);
}

function parseDate(text: string): Date | null {
  const date = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) return null;
  return date;
}

// Party values are copied; TRN and endpoint rules are checked by the validation engine, not here.
function party(input: InvoiceInput['seller']): NormalizedParty {
  const result: NormalizedParty = { name: input.name.trim() };
  if (input.trn !== undefined && input.trn.trim() !== '') result.trn = input.trn.trim();
  if (input.endpointId) result.endpointId = input.endpointId.trim();
  if (input.legalId) result.legalId = input.legalId.trim();
  if (input.legalIdType) result.legalIdType = input.legalIdType;
  if (input.legalAuthority) result.legalAuthority = input.legalAuthority.trim();
  if (input.emirate) result.emirate = input.emirate;
  if (input.address) {
    result.address = {};
    if (input.address.street) result.address.street = input.address.street.trim();
    if (input.address.city) result.address.city = input.address.city.trim();
    if (input.address.postalZone) result.address.postalZone = input.address.postalZone.trim();
    if (input.address.countryCode) result.address.countryCode = input.address.countryCode.toUpperCase();
  }
  return result;
}

// Returns the normalized invoice, or null with the issues that stop it from being saved.
export function normalizeInvoice(input: InvoiceInput): {
  invoice: NormalizedInvoice | null;
  issues: IngestIssue[];
} {
  const issues: IngestIssue[] = [];

  const issueDate = parseDate(input.issueDate);
  if (!issueDate) {
    issues.push({
      column: 'issueDate',
      value: input.issueDate,
      message: 'Issue date is not a real date.',
      fix: 'Use YYYY-MM-DD.',
    });
  }
  const dueDate = input.dueDate ? parseDate(input.dueDate) : undefined;
  if (input.dueDate && !dueDate) {
    issues.push({
      column: 'dueDate',
      value: input.dueDate,
      message: 'Due date is not a real date.',
      fix: 'Use YYYY-MM-DD.',
    });
  }

  const seller = party(input.seller);
  const buyer = party(input.buyer);

  const lines: NormalizedLine[] = [];
  let lineExtension = 0;
  let vatTotal = 0;
  const breakdown = new Map<
    string,
    { category: 'S' | 'Z' | 'E'; rate: number; taxable: number; tax: number }
  >();

  input.lines.forEach((line, index) => {
    const quantity = Number(line.quantity);
    const unitPrice = Number(line.unitPrice);
    const vatRate = Number(line.vatRate);
    const where = `lines[${index}]`;
    if (quantity < 0)
      issues.push({
        row: index + 1,
        column: `${where}.quantity`,
        value: String(line.quantity),
        message: 'Quantity cannot be negative.',
      });
    if (unitPrice < 0)
      issues.push({
        row: index + 1,
        column: `${where}.unitPrice`,
        value: String(line.unitPrice),
        message: 'Unit price cannot be negative.',
      });
    if (vatRate < 0 || vatRate > 100)
      issues.push({
        row: index + 1,
        column: `${where}.vatRate`,
        value: String(line.vatRate),
        message: 'VAT rate must be between 0 and 100.',
      });

    // Line net = line amount (quantity x unit price) minus the discount. Negative discounts are a rule error.
    const grossCents = Math.round(quantity * unitPrice * 100);
    const discountCents = line.discount === undefined ? 0 : Math.round(Number(line.discount) * 100);
    const netCents = grossCents - discountCents;
    const taxCents = Math.round((netCents * vatRate) / 100);
    lineExtension += netCents;
    vatTotal += taxCents;

    const key = `${line.vatCategory}|${vatRate}`;
    const group = breakdown.get(key) ?? { category: line.vatCategory, rate: vatRate, taxable: 0, tax: 0 };
    group.taxable += netCents;
    group.tax += taxCents;
    breakdown.set(key, group);

    lines.push({
      lineNo: index + 1,
      description: line.description.trim(),
      quantity,
      unitCode: (line.unitCode ?? DEFAULT_UNIT_CODE).toUpperCase(),
      unitPrice: unitPrice.toFixed(4),
      vatCategory: line.vatCategory,
      vatRate,
      commodityCode: line.commodityCode?.trim(),
      discount: line.discount === undefined ? undefined : centsText(discountCents),
      itemCode: line.itemCode?.trim(),
      isService: line.isService,
      lineTaxAmount: line.lineTaxAmount === undefined ? undefined : Number(line.lineTaxAmount).toFixed(2),
      lineNet: centsText(netCents),
    });
  });

  if (issues.length > 0 || !issueDate) return { invoice: null, issues };

  const invoice: NormalizedInvoice = {
    docType: input.docType,
    docNumber: input.docNumber.trim(),
    issueDate,
    issueTime: input.issueTime,
    dueDate: dueDate ?? undefined,
    currency: (input.currency ?? 'AED').toUpperCase(),
    seller,
    buyer,
    paymentMeans: input.paymentMeans,
    transactionType: input.transactionType,
    customizationId: input.customizationId,
    profileId: input.profileId,
    taxCurrency: input.taxCurrency,
    taxAmountInTaxCurrency:
      input.taxAmountInTaxCurrency === undefined
        ? undefined
        : Number(input.taxAmountInTaxCurrency).toFixed(2),
    declaredTotals: input.declaredTotals
      ? {
          net: Number(input.declaredTotals.net).toFixed(2),
          tax: Number(input.declaredTotals.tax).toFixed(2),
          gross: Number(input.declaredTotals.gross).toFixed(2),
          payable: Number(input.declaredTotals.payable).toFixed(2),
        }
      : undefined,
    referencedInvoice: input.referencedInvoice
      ? {
          docNumber: input.referencedInvoice.docNumber.trim(),
          issueDate: input.referencedInvoice.issueDate
            ? (parseDate(input.referencedInvoice.issueDate) ?? undefined)
            : undefined,
        }
      : undefined,
    lines,
    totals: {
      lineExtension: centsText(lineExtension),
      taxExclusive: centsText(lineExtension),
      vatTotal: centsText(vatTotal),
      taxInclusive: centsText(lineExtension + vatTotal),
      payable: centsText(lineExtension + vatTotal),
      vatBreakdown: [...breakdown.values()].map((group) => ({
        category: group.category,
        rate: group.rate,
        taxable: centsText(group.taxable),
        tax: centsText(group.tax),
      })),
    },
  };
  return { invoice, issues };
}
