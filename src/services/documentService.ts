// Cockpit subset: view one document, edit its fields, apply one suggested fix. Every change is re-validated.
// Scope: every lookup merges scopeFilter(actor, companyParam), so a user reaches only its own documents (404 otherwise).
import type { Types } from 'mongoose';
import { InvoiceInputSchema, type InvoiceInput } from '../shared/index.js';
import { Document } from '../models/index.js';
import { scopeFilter, type AuthUser } from '../security/scope.js';
import { HttpError } from '../utils/errors.js';
import { normalizeInvoice, type NormalizedInvoice } from '../ingest/normalize.js';
import { hasErrors, validateInvoice } from '../validation/rules.js';
import { applyFix } from '../validation/fixes.js';
import { writeAudit } from './auditService.js';
import { documentFields, participantOf } from './ingestService.js';
import { notFound, parseObjectId } from './permissions.js';
import { compareTotals } from './totalsComparison.js';

// Statuses in which a person may still change a document. ERROR (the send failed) and REJECTED (by SAP DRC) can be
// corrected and sent again; a document with an FTA verdict is locked first (assertEditable), whatever its status.
const EDITABLE = ['VALIDATION_FAILED', 'READY', 'ERROR', 'REJECTED'] as const;

function iso(date: Date | null | undefined): string | undefined {
  return date ? date.toISOString().slice(0, 10) : undefined;
}

// Drops empty values, so the result passes the strict input schema.
function clean<T>(value: T): T {
  if (Array.isArray(value)) return value.map(clean) as T;
  if (value && typeof value === 'object') {
    const kept = Object.entries(value as Record<string, unknown>).filter(
      ([, item]) => item !== undefined && item !== null && item !== '',
    );
    return Object.fromEntries(kept.map(([key, item]) => [key, clean(item)])) as T;
  }
  return value;
}

interface StoredParty {
  name?: string;
  trn?: string;
  endpointId?: string;
  legalId?: string;
  legalIdType?: string;
  legalAuthority?: string;
  emirate?: string;
  address?: Record<string, string | undefined>;
}

// Stored document -> the input shape (so an edit is the same operation as an upload).
export function docToInput(doc: {
  docType: string;
  docNumber: string;
  issueDate: Date;
  issueTime?: string | null;
  dueDate?: Date | null;
  currency?: string | null;
  seller: StoredParty;
  buyer: StoredParty;
  paymentMeans?: Record<string, string | undefined> | null;
  referencedInvoice?: { docNumber?: string; issueDate?: Date | null } | null;
  transactionType?: string | null;
  customizationId?: string | null;
  profileId?: string | null;
  taxCurrency?: string | null;
  taxAmountInTaxCurrency?: { toString(): string } | null;
  declaredTotals?: Record<'net' | 'tax' | 'gross' | 'payable', { toString(): string } | undefined> | null;
  lines: {
    description: string;
    quantity: number;
    unitCode?: string | null;
    unitPrice: { toString(): string };
    vatCategory: string;
    vatRate: number;
    commodityCode?: string | null;
    discount?: { toString(): string } | null;
    itemCode?: string | null;
    isService?: boolean | null;
    lineTaxAmount?: { toString(): string } | null;
  }[];
}): Record<string, unknown> {
  const declared = doc.declaredTotals;
  return clean({
    docType: doc.docType,
    docNumber: doc.docNumber,
    issueDate: iso(doc.issueDate),
    issueTime: doc.issueTime ?? undefined,
    dueDate: iso(doc.dueDate),
    currency: doc.currency ?? undefined,
    seller: doc.seller,
    buyer: doc.buyer,
    paymentMeans: doc.paymentMeans ?? undefined,
    transactionType: doc.transactionType ?? undefined,
    customizationId: doc.customizationId ?? undefined,
    profileId: doc.profileId ?? undefined,
    taxCurrency: doc.taxCurrency ?? undefined,
    taxAmountInTaxCurrency: doc.taxAmountInTaxCurrency?.toString(),
    declaredTotals:
      declared && declared.net && declared.tax && declared.gross && declared.payable
        ? {
            net: declared.net.toString(),
            tax: declared.tax.toString(),
            gross: declared.gross.toString(),
            payable: declared.payable.toString(),
          }
        : undefined,
    referencedInvoice: doc.referencedInvoice
      ? {
          docNumber: doc.referencedInvoice.docNumber,
          issueDate: iso(doc.referencedInvoice.issueDate ?? undefined),
        }
      : undefined,
    lines: doc.lines.map((line) => ({
      description: line.description,
      quantity: line.quantity,
      unitCode: line.unitCode ?? undefined,
      unitPrice: line.unitPrice.toString(),
      vatCategory: line.vatCategory,
      vatRate: line.vatRate,
      commodityCode: line.commodityCode ?? undefined,
      discount: line.discount?.toString(),
      itemCode: line.itemCode ?? undefined,
      isService: line.isService ?? undefined,
      lineTaxAmount: line.lineTaxAmount?.toString(),
    })),
  });
}

// Decimal128 values leave the API as plain decimal text ("105.00").
function money(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function instant(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

interface DetailSource {
  _id: Types.ObjectId;
  edocId?: string | null;
  docType: string;
  docNumber: string;
  uuid: string;
  status: string;
  issueDate: Date;
  issueTime?: string | null;
  dueDate?: Date | null;
  currency: string;
  seller: unknown;
  buyer: unknown;
  lines: unknown[];
  totals?: {
    lineExtension?: unknown;
    taxExclusive?: unknown;
    vatTotal?: unknown;
    taxInclusive?: unknown;
    payable?: unknown;
    vatBreakdown?: unknown;
  } | null;
  declaredTotals?: { net?: unknown; tax?: unknown; gross?: unknown; payable?: unknown } | null;
  customizationId?: string | null;
  profileId?: string | null;
  taxCurrency?: string | null;
  batchId?: Types.ObjectId | null;
  validation: unknown[];
  submission?: {
    attempts?: number;
    submittedAt?: Date | null;
    lastError?: string | null;
    drcMessageId?: string | null;
  } | null;
  delivery?: { status?: string; at?: Date | null } | null;
  tdd?: { status?: string; at?: Date | null } | null;
  authorityResponse?: {
    responseCode?: string;
    issues?: { code?: string; text?: string; path?: string }[];
    at?: Date | null;
  } | null;
  ftaVerdict?: string | null;
  lockedAt?: Date | null;
  sourceSystem: string;
  ownerType: string;
  createdAt?: Date;
}

export function documentDetail(doc: DetailSource) {
  const totals = doc.totals
    ? {
        lineExtension: money(doc.totals.lineExtension),
        taxExclusive: money(doc.totals.taxExclusive),
        vatTotal: money(doc.totals.vatTotal),
        taxInclusive: money(doc.totals.taxInclusive),
        payable: money(doc.totals.payable),
        vatBreakdown: doc.totals.vatBreakdown ?? [],
      }
    : null;
  const declaredTotals = doc.declaredTotals
    ? {
        net: money(doc.declaredTotals.net),
        tax: money(doc.declaredTotals.tax),
        gross: money(doc.declaredTotals.gross),
        payable: money(doc.declaredTotals.payable),
      }
    : null;
  return {
    id: String(doc._id),
    edocId: doc.edocId ?? null,
    docType: doc.docType,
    docNumber: doc.docNumber,
    uuid: doc.uuid,
    status: doc.status,
    issueDate: iso(doc.issueDate),
    issueTime: doc.issueTime ?? null,
    dueDate: iso(doc.dueDate),
    currency: doc.currency,
    customizationId: doc.customizationId ?? null,
    profileId: doc.profileId ?? null,
    taxCurrency: doc.taxCurrency ?? null,
    batchId: doc.batchId ? String(doc.batchId) : null,
    seller: doc.seller,
    buyer: doc.buyer,
    lines: doc.lines,
    totals,
    declaredTotals,
    totalsComparison: compareTotals(doc.declaredTotals, doc.totals),
    validation: doc.validation,
    submission: {
      attempts: doc.submission?.attempts ?? 0,
      submittedAt: instant(doc.submission?.submittedAt),
      lastError: doc.submission?.lastError ?? null,
      drcMessageId: doc.submission?.drcMessageId ?? null,
    },
    delivery: { status: doc.delivery?.status ?? 'pending', at: instant(doc.delivery?.at) },
    tdd: { status: doc.tdd?.status ?? 'pending', at: instant(doc.tdd?.at) },
    authorityResponse: doc.authorityResponse
      ? {
          responseCode: doc.authorityResponse.responseCode ?? null,
          issues: (doc.authorityResponse.issues ?? []).map((issue) => ({
            code: issue.code ?? null,
            text: issue.text ?? null,
            path: issue.path ?? null,
          })),
          at: instant(doc.authorityResponse.at),
        }
      : null,
    ftaVerdict: doc.ftaVerdict ?? null,
    lockedAt: instant(doc.lockedAt),
    sourceSystem: doc.sourceSystem,
    ownerType: doc.ownerType,
    createdAt: instant(doc.createdAt),
  };
}

// Loads a document the actor may see. companyParam is read only for a superadmin.
async function loadScoped(actor: AuthUser, id: string, companyParam?: string) {
  const doc = await Document.findOne({ _id: parseObjectId(id), ...scopeFilter(actor, companyParam) });
  if (!doc) throw notFound();
  return doc;
}

function assertEditable(doc: { status: string; lockedAt?: Date | null; ftaVerdict?: string | null }): void {
  if (doc.lockedAt || doc.ftaVerdict) {
    throw new HttpError(
      409,
      'locked',
      'The tax authority has given its verdict. This document is final and cannot be changed.',
    );
  }
  if (!(EDITABLE as readonly string[]).includes(doc.status)) {
    throw new HttpError(409, 'not_editable', 'This document has been submitted and cannot be changed.');
  }
}

// Validates the merged input, then saves the document with its new status and issues.
async function applyInput(
  actor: AuthUser,
  doc: Awaited<ReturnType<typeof loadScoped>>,
  merged: Record<string, unknown>,
  action: 'document.edit' | 'document.fix' | 'document.revalidate',
  details: Record<string, string>,
) {
  const parsed = InvoiceInputSchema.safeParse(merged);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new HttpError(
      400,
      'validation_failed',
      `Invalid change: ${first?.path.join('.') || 'body'} ${first?.message ?? ''}`.trim(),
    );
  }
  const { invoice, issues } = normalizeInvoice(parsed.data as InvoiceInput);
  if (!invoice) {
    throw new HttpError(
      400,
      'validation_failed',
      `Invalid change: ${issues[0]?.column ?? 'body'} ${issues[0]?.message ?? ''}`.trim(),
    );
  }

  const companyId = doc.companyId;
  const ruleIssues = validateInvoice({
    invoice,
    companyParticipantId: await participantOf(companyId),
    now: new Date(),
    partyDetailsRequired: doc.partyDetailsRequired,
  });
  const fields = documentFields(invoice as NormalizedInvoice, companyId, invoice.seller.trn ?? '', {
    partyDetailsRequired: doc.partyDetailsRequired,
  });
  // The UUID is fixed once a document exists: DRC and the ERP poll by it.
  const { uuid: _uuid, ...withoutUuid } = fields;
  const fromStatus = doc.status;
  doc.set({
    ...withoutUuid,
    status: hasErrors(ruleIssues) ? 'VALIDATION_FAILED' : 'READY',
    validation: ruleIssues,
  });
  await doc.save();

  await writeAudit({
    companyId: String(companyId),
    ownerId: String(doc.ownerId),
    actor: { type: 'user', id: actor.id, role: actor.role },
    action,
    target: { type: 'document', id: String(doc._id), label: doc.docNumber },
    details: { ...details, status: doc.status, from: fromStatus, to: doc.status },
  });
  return doc;
}

export async function getDocument(actor: AuthUser, id: string, companyParam?: string) {
  const doc = await Document.findOne({ _id: parseObjectId(id), ...scopeFilter(actor, companyParam) })
    .select('-payloadXml')
    .lean();
  if (!doc) throw notFound();
  return documentDetail(doc as unknown as Parameters<typeof documentDetail>[0]);
}

export async function editDocument(
  actor: AuthUser,
  id: string,
  patch: Partial<InvoiceInput>,
  companyParam?: string,
) {
  const doc = await loadScoped(actor, id, companyParam);
  assertEditable(doc);
  const merged = { ...docToInput(doc.toObject() as unknown as Parameters<typeof docToInput>[0]), ...patch };
  const saved = await applyInput(actor, doc, merged, 'document.edit', {
    fields: Object.keys(patch).join(','),
  });
  return documentDetail(
    (await Document.findById(saved._id).select('-payloadXml').lean()) as unknown as Parameters<
      typeof documentDetail
    >[0],
  );
}

// Re-runs the rules on the stored document without changing any field. Locked, in-flight and sent documents are refused.
export async function revalidateDocument(actor: AuthUser, id: string, companyParam?: string) {
  const doc = await loadScoped(actor, id, companyParam);
  assertEditable(doc);
  const merged = docToInput(doc.toObject() as unknown as Parameters<typeof docToInput>[0]);
  const saved = await applyInput(actor, doc, merged, 'document.revalidate', {});
  return documentDetail(
    (await Document.findById(saved._id).select('-payloadXml').lean()) as unknown as Parameters<
      typeof documentDetail
    >[0],
  );
}

// Applies one suggested fix. The server recomputes the new value from the stored one; the client names only the fix id.
export async function applyDocumentFix(actor: AuthUser, id: string, fixId: string, companyParam?: string) {
  const doc = await loadScoped(actor, id, companyParam);
  assertEditable(doc);
  const issue = doc.validation.find((item) => item.fix?.id === fixId);
  if (!issue?.fix) throw notFound();

  const path = issue.fix.patch?.path as string;
  const current = path === 'seller.trn' ? doc.seller.trn : path === 'buyer.trn' ? doc.buyer.trn : undefined;
  const newValue = applyFix(fixId, path, typeof current === 'string' ? current : undefined);

  const input = docToInput(doc.toObject() as unknown as Parameters<typeof docToInput>[0]);
  const [party, field] = path.split('.') as ['seller' | 'buyer', 'trn'];
  const partyInput = (party === 'seller' ? input.seller : input.buyer) as Record<string, unknown>;
  const changed = { ...partyInput, [field]: newValue };
  const merged = party === 'seller' ? { ...input, seller: changed } : { ...input, buyer: changed };
  const saved = await applyInput(actor, doc, merged, 'document.fix', { fix: fixId, path });
  return documentDetail(
    (await Document.findById(saved._id).select('-payloadXml').lean()) as unknown as Parameters<
      typeof documentDetail
    >[0],
  );
}

// Discard (before SUBMITTED): the document stays in the audit trail with the reason, and no longer counts as a live one.
export async function discardDocument(
  actor: AuthUser,
  id: string,
  reason: string | undefined,
  companyParam?: string,
) {
  const doc = await loadScoped(actor, id, companyParam);
  if (doc.lockedAt || doc.ftaVerdict) {
    throw new HttpError(409, 'locked', 'The tax authority has given its verdict. This document is final.');
  }
  if (!['VALIDATION_FAILED', 'READY', 'ERROR'].includes(doc.status)) {
    throw new HttpError(
      409,
      'not_discardable',
      'Only documents that are not sent yet (or failed) can be discarded.',
    );
  }
  const result = await Document.updateOne(
    { _id: doc._id, status: doc.status },
    { $set: { status: 'DISCARDED', discardedAt: new Date(), discardedBy: actor.id } },
  );
  if (result.modifiedCount !== 1)
    throw new HttpError(409, 'not_discardable', 'The document changed. Reload and try again.');
  await writeAudit({
    companyId: String(doc.companyId),
    ownerId: String(doc.ownerId),
    actor: { type: 'user', id: actor.id, role: actor.role },
    action: 'document.discard',
    target: { type: 'document', id: String(doc._id), label: doc.docNumber },
    details: { from: doc.status, to: 'DISCARDED', reason: (reason ?? '').slice(0, 200) },
  });
  return getDocument(actor, id, companyParam);
}
