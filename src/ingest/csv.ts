/* eslint-disable security/detect-object-injection -- record keys are CSV header names, checked against the known-column list (KNOWN) before use */
// CSV importer: RFC 4180 quoting, one row per invoice line. Rows with the same docType, docNumber and seller TRN
// form one invoice. Invoice-level columns must hold the same value on every line of that invoice.
//
// Two templates are accepted, and any file may use either set of names:
// - the current 25-column template (CSV_REQUIRED + CSV_OPTIONAL, the one that is downloaded);
// - the old 53-column template: its header names are mapped to the model names (LEGACY_ALIASES) and its extra
//   columns (LEGACY_EXTRA) are read. Unknown columns are ignored and listed in one warning line.
import { shortValue, type IngestIssue } from './types.js';

// Cells that must hold a plain number or a YYYY-MM-DD date. Checked per cell, so the error names the row and column.
const NUMBER_COLUMNS = [
  'quantity',
  'unitPrice',
  'vatRate',
  'discount',
  'lineTaxAmount',
  'declaredNet',
  'declaredTax',
  'declaredGross',
  'declaredPayable',
  'taxAmountInTaxCurrency',
] as const;
const DATE_COLUMNS = ['issueDate', 'dueDate'] as const;
// A plain number: digits, an optional minus sign and an optional decimal part.
const isPlainNumber = (value: string) => /^-?\d+$/.test(value) || /^-?\d+\.\d+$/.test(value);
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function cellIssues(record: Record<string, string | undefined>, row: number): IngestIssue[] {
  const issues: IngestIssue[] = [];
  for (const column of NUMBER_COLUMNS) {
    const value = record[column];
    if (value !== undefined && !isPlainNumber(value)) {
      issues.push({
        row,
        column,
        value: shortValue(value),
        message: `${column} must be a number.`,
        fix: 'Enter a plain number, for example 2 or 150.50 (no currency sign and no thousands separator).',
      });
    }
  }
  for (const column of DATE_COLUMNS) {
    const value = record[column];
    if (value !== undefined && !DATE_PATTERN.test(value)) {
      issues.push({
        row,
        column,
        value: shortValue(value),
        message: `${column} must be a date (YYYY-MM-DD).`,
        fix: 'Enter the date as YYYY-MM-DD, for example 2026-12-01.',
      });
    }
  }
  const service = record.isService;
  if (service !== undefined && toBoolean(service) === undefined) {
    issues.push({
      row,
      column: 'isService',
      value: shortValue(service),
      message: 'isService must be Y or N.',
      fix: 'Enter Y for a service or N for goods.',
    });
  }
  const transactionType = record.transactionType;
  if (transactionType !== undefined && !/^\d{8}$/.test(transactionType)) {
    issues.push({
      row,
      column: 'transactionType',
      value: shortValue(transactionType),
      message: 'transactionType must be 8 digits.',
      fix: 'Enter the 8-digit transaction type code, for example 00000000.',
    });
  }
  return issues;
}

export const CSV_REQUIRED = [
  'docType',
  'docNumber',
  'issueDate',
  'sellerName',
  'sellerTrn',
  'buyerName',
  'description',
  'quantity',
  'unitPrice',
  'vatCategory',
  'vatRate',
] as const;

// The 25-column template (the one that is downloaded). Its order does not change.
export const CSV_OPTIONAL = [
  'currency',
  'issueTime',
  'dueDate',
  'buyerTrn',
  'sellerEmirate',
  'buyerEmirate',
  'sellerEndpointId',
  'buyerEndpointId',
  'unitCode',
  'commodityCode',
  'referencedInvoiceNumber',
  'referencedIssueDate',
  'paymentMeansCode',
  'iban',
] as const;

// Old 53-column template: header name -> model name.
export const LEGACY_ALIASES: Readonly<Record<string, string>> = {
  sellerTaxId: 'sellerTrn',
  buyerTaxId: 'buyerTrn',
  lineDescription: 'description',
  unit: 'unitCode',
  taxRate: 'vatRate',
  sellerState: 'sellerEmirate',
  buyerState: 'buyerEmirate',
  originalDocNumber: 'referencedInvoiceNumber',
};

// Old 53-column template: columns with no alias that the model stores.
export const LEGACY_EXTRA = [
  'country',
  'sellerAddress',
  'sellerCity',
  'sellerPostalCode',
  'buyerAddress',
  'buyerCity',
  'buyerPostalCode',
  'sellerLegalId',
  'sellerLegalIdType',
  'sellerLegalAuthority',
  'buyerLegalId',
  'buyerLegalIdType',
  'buyerLegalAuthority',
  'itemCode',
  'discount',
  'isService',
  'lineTaxAmount',
  'customizationId',
  'profileId',
  'transactionType',
  'bic',
  'taxCurrency',
  'taxAmountInTaxCurrency',
  'declaredNet',
  'declaredTax',
  'declaredGross',
  'declaredPayable',
] as const;

const KNOWN = new Set<string>([
  ...CSV_REQUIRED,
  ...CSV_OPTIONAL,
  ...LEGACY_EXTRA,
  ...Object.keys(LEGACY_ALIASES),
]);
// Columns that describe the invoice, not the line: they must match on every line of an invoice.
const INVOICE_LEVEL = [
  'docType',
  'docNumber',
  'issueDate',
  'sellerName',
  'sellerTrn',
  'buyerName',
  'currency',
  'issueTime',
  'dueDate',
  'buyerTrn',
  'sellerEmirate',
  'buyerEmirate',
  'sellerEndpointId',
  'buyerEndpointId',
  'referencedInvoiceNumber',
  'referencedIssueDate',
  'paymentMeansCode',
  'iban',
  'country',
  'sellerAddress',
  'sellerCity',
  'sellerPostalCode',
  'sellerLegalId',
  'sellerLegalIdType',
  'sellerLegalAuthority',
  'buyerAddress',
  'buyerCity',
  'buyerPostalCode',
  'buyerLegalId',
  'buyerLegalIdType',
  'buyerLegalAuthority',
  'transactionType',
  'customizationId',
  'profileId',
  'taxCurrency',
  'taxAmountInTaxCurrency',
  'declaredNet',
  'declaredTax',
  'declaredGross',
  'declaredPayable',
];

// RFC 4180 reader: quoted fields, doubled quotes, commas and line breaks inside quotes. Handles CRLF and LF.
export function parseCsvRows(text: string): string[][] {
  const source = text.startsWith('﻿') ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (quoted) throw new Error('A quoted field is not closed.');
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => !(cells.length === 1 && cells[0] === ''));
}

export interface CsvInvoice {
  index: number;
  firstRow: number;
  value: Record<string, unknown>;
  // True when the file has the seller address or legal ID columns (old template): missing values are errors.
  partyDetailsRequired: boolean;
}

export interface MappedRows {
  invoices: CsvInvoice[];
  errors: IngestIssue[];
  // One line per file, for example the list of ignored columns. Never blocks the file.
  warnings?: string[];
}

function cell(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

// Y/N (or yes/no, true/false) for isService. Undefined when the text is none of them.
function toBoolean(value: string): boolean | undefined {
  const text = value.trim().toLowerCase();
  if (['y', 'yes', 'true'].includes(text)) return true;
  if (['n', 'no', 'false'].includes(text)) return false;
  return undefined;
}

// Old template: an endpoint that is only the 10-digit TIN gets the 0235 scheme.
function endpointValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return /^\d{10}$/.test(value) ? `0235:${value}` : value;
}

// Old template: docType INV and CRN are the invoice and credit note types.
function docTypeValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const upper = value.toUpperCase();
  if (upper === 'INV') return 'invoice';
  if (upper === 'CRN') return 'creditNote';
  return value;
}

export function mapCsv(text: string): MappedRows {
  let rows: string[][];
  try {
    rows = parseCsvRows(text);
  } catch (err) {
    return {
      invoices: [],
      errors: [{ message: err instanceof Error ? err.message : 'The CSV file is not readable.' }],
      warnings: [],
    };
  }
  return mapRows(rows);
}

// The same rules for any source of rows (CSV text, or the cells of the Excel sheet). Row 1 is the header.
export function mapRows(rows: string[][]): MappedRows {
  const [header, ...body] = rows;
  if (!header) return { invoices: [], errors: [{ message: 'The file is empty.' }], warnings: [] };

  const errors: IngestIssue[] = [];
  // The header name as the model knows it (old template names are mapped here).
  const names = header.map((name) => {
    const trimmed = name.trim();
    return Object.hasOwn(LEGACY_ALIASES, trimmed) ? (LEGACY_ALIASES[trimmed] as string) : trimmed;
  });
  const unknown: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) errors.push({ row: 1, column: name, message: 'Column name appears twice.' });
    seen.add(name);
    if (!KNOWN.has(name) && !unknown.includes(name)) unknown.push(name);
  }
  for (const required of CSV_REQUIRED) {
    if (!seen.has(required))
      errors.push({
        row: 1,
        column: required,
        message: 'Required column is missing.',
        fix: 'Add the column (see the template).',
      });
  }
  // Seller address or legal ID in the file: those are required for the seller (old template).
  const partyDetailsRequired = seen.has('sellerAddress') || seen.has('sellerLegalId');
  const warnings = unknown.length > 0 ? [`Ignored unknown columns: ${unknown.join(', ')}.`] : [];
  if (errors.length > 0) return { invoices: [], errors, warnings };

  // One group per invoice: docType + docNumber + seller TRN. The first row fixes the invoice-level values.
  const groups = new Map<
    string,
    {
      index: number;
      firstRow: number;
      first: Record<string, string | undefined>;
      lines: Record<string, unknown>[];
    }
  >();
  for (let offset = 0; offset < body.length; offset += 1) {
    const values = body[offset] ?? [];
    const rowNumber = offset + 2;
    // A blank row is skipped; it still counts in the numbering, so later rows keep their row number.
    if (values.every((value) => !value?.trim())) continue;
    const record: Record<string, string | undefined> = {};
    names.forEach((name, column) => {
      record[name] = cell(values[column]);
    });
    record.docType = docTypeValue(record.docType);
    record.sellerEndpointId = endpointValue(record.sellerEndpointId);
    record.buyerEndpointId = endpointValue(record.buyerEndpointId);
    errors.push(...cellIssues(record, rowNumber));

    const key = `${record.docType ?? ''}|${record.docNumber ?? ''}|${record.sellerTrn ?? ''}`;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        index: groups.size + 1,
        firstRow: rowNumber,
        first: record,
        lines: [lineFrom(record)],
      });
      continue;
    }
    for (const column of INVOICE_LEVEL) {
      if (record[column] !== existing.first[column]) {
        errors.push({
          row: rowNumber,
          column,
          value: record[column] ?? '',
          message: 'This value differs from the first line of the same invoice.',
          fix: 'Use the same value on every line of the invoice.',
        });
      }
    }
    existing.lines.push(lineFrom(record));
  }

  const invoices: CsvInvoice[] = [...groups.values()].map((group) => {
    const value = invoiceFrom(group.first);
    value.lines = group.lines;
    return { index: group.index, firstRow: group.firstRow, value, partyDetailsRequired };
  });
  return { invoices, errors, warnings };
}

function lineFrom(record: Record<string, string | undefined>): Record<string, unknown> {
  const line: Record<string, unknown> = {
    description: record.description ?? '',
    quantity: record.quantity ?? '',
    unitPrice: record.unitPrice ?? '',
    vatCategory: record.vatCategory ?? '',
    vatRate: record.vatRate ?? '',
  };
  if (record.unitCode) line.unitCode = record.unitCode;
  if (record.commodityCode) line.commodityCode = record.commodityCode;
  if (record.discount) line.discount = record.discount;
  if (record.itemCode) line.itemCode = record.itemCode;
  if (record.lineTaxAmount) line.lineTaxAmount = record.lineTaxAmount;
  if (record.isService !== undefined) line.isService = toBoolean(record.isService);
  return line;
}

// Seller or buyer address from the address columns. The country column is the document's country.
function addressFrom(record: Record<string, string | undefined>, side: 'seller' | 'buyer') {
  const street = record[`${side}Address`];
  const city = record[`${side}City`];
  const postalZone = record[`${side}PostalCode`];
  const countryCode = record.country;
  if (!street && !city && !postalZone && !countryCode) return undefined;
  return {
    ...(street ? { street } : {}),
    ...(city ? { city } : {}),
    ...(postalZone ? { postalZone } : {}),
    ...(countryCode ? { countryCode } : {}),
  };
}

// Legal ID and its type and authority for one party (old template). Empty when the columns are absent.
function legalFrom(record: Record<string, string | undefined>, side: 'seller' | 'buyer') {
  const legal: Record<string, string> = {};
  if (record[`${side}LegalId`]) legal.legalId = record[`${side}LegalId`] as string;
  if (record[`${side}LegalIdType`]) legal.legalIdType = record[`${side}LegalIdType`] as string;
  if (record[`${side}LegalAuthority`]) legal.legalAuthority = record[`${side}LegalAuthority`] as string;
  return legal;
}

function invoiceFrom(record: Record<string, string | undefined>): Record<string, unknown> {
  const seller: Record<string, unknown> = {
    name: record.sellerName ?? '',
    trn: record.sellerTrn ?? '',
    ...legalFrom(record, 'seller'),
  };
  if (record.sellerEndpointId) seller.endpointId = record.sellerEndpointId;
  if (record.sellerEmirate) seller.emirate = record.sellerEmirate;
  const sellerAddress = addressFrom(record, 'seller');
  if (sellerAddress) seller.address = sellerAddress;
  const buyer: Record<string, unknown> = { name: record.buyerName ?? '', ...legalFrom(record, 'buyer') };
  if (record.buyerTrn) buyer.trn = record.buyerTrn;
  if (record.buyerEndpointId) buyer.endpointId = record.buyerEndpointId;
  if (record.buyerEmirate) buyer.emirate = record.buyerEmirate;
  const buyerAddress = addressFrom(record, 'buyer');
  if (buyerAddress) buyer.address = buyerAddress;

  const value: Record<string, unknown> = {
    docType: record.docType ?? '',
    docNumber: record.docNumber ?? '',
    issueDate: record.issueDate ?? '',
    seller,
    buyer,
    lines: [lineFrom(record)],
  };
  if (record.currency) value.currency = record.currency;
  if (record.issueTime) value.issueTime = record.issueTime;
  if (record.dueDate) value.dueDate = record.dueDate;
  if (record.transactionType) value.transactionType = record.transactionType;
  if (record.customizationId) value.customizationId = record.customizationId;
  if (record.profileId) value.profileId = record.profileId;
  if (record.taxCurrency) value.taxCurrency = record.taxCurrency;
  if (record.taxAmountInTaxCurrency) value.taxAmountInTaxCurrency = record.taxAmountInTaxCurrency;
  const declared = ['declaredNet', 'declaredTax', 'declaredGross', 'declaredPayable'] as const;
  if (declared.every((name) => record[name] !== undefined)) {
    value.declaredTotals = {
      net: record.declaredNet,
      tax: record.declaredTax,
      gross: record.declaredGross,
      payable: record.declaredPayable,
    };
  }
  if (record.paymentMeansCode || record.iban || record.bic) {
    value.paymentMeans = {
      ...(record.paymentMeansCode ? { code: record.paymentMeansCode } : {}),
      ...(record.iban ? { iban: record.iban } : {}),
      ...(record.bic ? { bic: record.bic } : {}),
    };
  }
  if (record.referencedInvoiceNumber) {
    value.referencedInvoice = {
      docNumber: record.referencedInvoiceNumber,
      ...(record.referencedIssueDate ? { issueDate: record.referencedIssueDate } : {}),
    };
  }
  return value;
}
