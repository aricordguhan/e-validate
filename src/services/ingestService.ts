// Ingest: parse a file, check every invoice, classify duplicates, then (for upload) save the batch in one transaction.
// Preview saves nothing. The server always parses the file again itself; a preview result is never trusted.
//
// Two levels of failure:
// - structural (cannot be stored at all: bad schema, impossible date, negative amount): refused, not saved;
// - rule failures (a TRN with spaces, a missing endpoint...): saved as VALIDATION_FAILED so they can be fixed.
import { createHash } from 'node:crypto';
import { Types, type ClientSession } from 'mongoose';
import { InvoiceInputSchema } from '../shared/index.js';
import { withTransaction } from '../db.js';
import { Batch, Company, Document } from '../models/index.js';
import { mapCsv } from '../ingest/csv.js';
import { mapXlsx } from '../ingest/xlsx.js';
import { parseJsonInvoices, type RawItem } from '../ingest/json.js';
import { normalizeInvoice, type NormalizedInvoice } from '../ingest/normalize.js';
import { mapUbl } from '../ingest/ubl.js';
import type { IngestIssue } from '../ingest/types.js';
import { documentUuid } from '../ingest/uuid.js';
import { hasErrors, validateInvoice, type RuleIssue } from '../validation/rules.js';
import type { AuthUser } from '../security/scope.js';
import { HttpError } from '../utils/errors.js';
import { writeAudit } from './auditService.js';
import { companyForCreate } from './permissions.js';

export type IngestFormat = 'json' | 'csv' | 'xml' | 'xlsx';
export type DuplicateMode = 'replace' | 'skip';
// Dedupe result. Structural refusals are 'rejected'; rule failures keep 'ready' and set ruleErrors.
export type Outcome = 'ready' | 'replace' | 'duplicate_blocked' | 'rejected';

// Only these statuses may be replaced by a re-sent invoice (before submission). See PLAN section 1.5.
const REPLACEABLE = ['VALIDATION_FAILED', 'READY', 'DISCARDED'] as const;
const BLOCKED_MESSAGE =
  'This document number is already in use for this seller. It can be replaced only while it has not been submitted.';

export type DocIssue = RuleIssue;

export interface Candidate {
  index: number;
  row: number;
  docNumber: string;
  docType: string;
  buyerName: string;
  issueDate: string;
  total: string;
  vatTotal: string;
  issues: DocIssue[];
  ruleErrors: boolean;
  invoice: NormalizedInvoice | null;
  outcome: Outcome;
  partyDetailsRequired: boolean;
  existingId?: Types.ObjectId;
  message?: string;
}

export function sha256Of(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

export interface ParsedFile {
  items: RawItem[];
  errors: IngestIssue[];
  // One line per file (for example the ignored columns). Never blocks the file.
  warnings: string[];
}

export async function parseFile(format: IngestFormat, buffer: Buffer): Promise<ParsedFile> {
  if (format === 'xlsx') {
    const mapped = await mapXlsx(buffer);
    return {
      items: mapped.invoices.map((item) => ({
        row: item.firstRow,
        value: item.value,
        partyDetailsRequired: item.partyDetailsRequired,
      })),
      errors: mapped.errors,
      warnings: mapped.warnings ?? [],
    };
  }
  const text = buffer.toString('utf8');
  if (format === 'json') return { ...parseJsonInvoices(text), warnings: [] };
  if (format === 'csv') {
    const mapped = mapCsv(text);
    return {
      items: mapped.invoices.map((item) => ({
        row: item.firstRow,
        value: item.value,
        partyDetailsRequired: item.partyDetailsRequired,
      })),
      errors: mapped.errors,
      warnings: mapped.warnings ?? [],
    };
  }
  const mapped = mapUbl(text);
  return {
    items: mapped.invoices.map((item) => ({ row: item.index, value: item.value })),
    errors: mapped.errors,
    warnings: [],
  };
}

function structuralIssue(path: string | null, message: string): DocIssue {
  return {
    ruleId: 'ING-STRUCTURE',
    severity: 'error',
    path: path ?? '',
    message,
  };
}

// Checks the item against the schema and the normalization, then the validation rules.
export function prepare(
  items: RawItem[],
  companyParticipantId?: string,
  now: Date = new Date(),
): Candidate[] {
  return items.map((item, offset) => {
    const base = {
      index: offset + 1,
      row: item.row,
      docNumber: '',
      docType: '',
      buyerName: '',
      issueDate: '',
      total: '',
      vatTotal: '',
      ruleErrors: false,
      partyDetailsRequired: item.partyDetailsRequired ?? false,
    };
    const parsed = InvoiceInputSchema.safeParse(item.value);
    if (!parsed.success) {
      const raw = (item.value ?? {}) as Record<string, unknown>;
      return {
        ...base,
        docNumber: typeof raw.docNumber === 'string' ? raw.docNumber : '',
        docType: typeof raw.docType === 'string' ? raw.docType : '',
        issues: parsed.error.issues.map((issue) =>
          structuralIssue(issue.path.map((part) => String(part)).join('.') || null, issue.message),
        ),
        invoice: null,
        outcome: 'rejected' as const,
      };
    }
    const { invoice, issues } = normalizeInvoice(parsed.data);
    if (!invoice) {
      return {
        ...base,
        docNumber: parsed.data.docNumber,
        docType: parsed.data.docType,
        issues: issues.map((issue) => structuralIssue(issue.column ?? null, issue.message)),
        invoice: null,
        outcome: 'rejected' as const,
      };
    }
    const ruleIssues = validateInvoice({
      invoice,
      companyParticipantId,
      now,
      partyDetailsRequired: base.partyDetailsRequired,
    });
    return {
      ...base,
      docNumber: invoice.docNumber,
      docType: invoice.docType,
      buyerName: invoice.buyer.name,
      issueDate: invoice.issueDate.toISOString().slice(0, 10),
      total: invoice.totals.payable,
      vatTotal: invoice.totals.vatTotal,
      issues: ruleIssues,
      ruleErrors: hasErrors(ruleIssues),
      invoice,
      outcome: 'ready' as const,
    };
  });
}

// The Peppol participant ID of a company (used by the endpoint rule). Undefined if the company is unknown.
export async function participantOf(companyId: Types.ObjectId): Promise<string | undefined> {
  const company = await Company.findById(companyId).select('peppolParticipantId').lean();
  return company?.peppolParticipantId;
}

interface ClassifyContext {
  companyId: Types.ObjectId;
  actor: { role: 'superadmin' | 'admin' | 'controller' | 'user' | 'erp'; id: string };
  duplicates: DuplicateMode;
}

// May this actor replace this existing document? A user only its own; an ERP system only its own.
function mayReplace(existing: { ownerId: Types.ObjectId }, actor: ClassifyContext['actor']): boolean {
  if (actor.role === 'user' || actor.role === 'erp') return String(existing.ownerId) === actor.id;
  return true;
}

export async function classify(candidates: Candidate[], ctx: ClassifyContext): Promise<void> {
  const seenInFile = new Set<string>();
  for (const candidate of candidates) {
    const invoice = candidate.invoice;
    if (!invoice) continue;
    const sellerTrn = invoice.seller.trn ?? '';
    const key = `${sellerTrn}|${invoice.docType}|${invoice.docNumber}`;
    if (seenInFile.has(key)) {
      candidate.outcome = 'duplicate_blocked';
      candidate.message = 'The same document number appears more than once in this file.';
      continue;
    }
    seenInFile.add(key);

    const existing = await Document.findOne({
      companyId: ctx.companyId,
      country: 'AE' as const,
      'seller.trn': sellerTrn,
      docType: invoice.docType,
      docNumber: invoice.docNumber,
    })
      .select('status ownerId ownerType lockedAt')
      .lean();

    if (!existing) {
      candidate.outcome = 'ready';
      continue;
    }
    const replaceable =
      ctx.duplicates === 'replace' &&
      (REPLACEABLE as readonly string[]).includes(existing.status) &&
      !existing.lockedAt &&
      mayReplace(existing, ctx.actor);
    if (replaceable) {
      candidate.outcome = 'replace';
      candidate.existingId = existing._id;
    } else {
      candidate.outcome = 'duplicate_blocked';
      candidate.message = BLOCKED_MESSAGE;
    }
  }
}

export function documentFields(
  invoice: NormalizedInvoice,
  companyId: Types.ObjectId,
  sellerTrn: string,
  options: { partyDetailsRequired?: boolean } = {},
) {
  return {
    companyId,
    country: 'AE' as const,
    docType: invoice.docType,
    docNumber: invoice.docNumber,
    uuid: documentUuid(String(companyId), sellerTrn, invoice.docType, invoice.docNumber),
    issueDate: invoice.issueDate,
    issueTime: invoice.issueTime,
    dueDate: invoice.dueDate,
    currency: invoice.currency,
    seller: invoice.seller,
    buyer: invoice.buyer,
    paymentMeans: invoice.paymentMeans,
    lines: invoice.lines,
    totals: invoice.totals,
    referencedInvoice: invoice.referencedInvoice,
    transactionType: invoice.transactionType,
    customizationId: invoice.customizationId,
    profileId: invoice.profileId,
    taxCurrency: invoice.taxCurrency,
    taxAmountInTaxCurrency: invoice.taxAmountInTaxCurrency,
    declaredTotals: invoice.declaredTotals,
    partyDetailsRequired: options.partyDetailsRequired ?? false,
    ftaVerdict: null,
  };
}

export interface StoredResult {
  index: number;
  id: string | null;
  uuid: string | null;
  status: string;
  saved: boolean;
  errorCount: number;
  validation: DocIssue[];
}

interface StoreParams {
  companyId: Types.ObjectId;
  actor: { type: 'user' | 'erp'; id: string; role: 'superadmin' | 'admin' | 'controller' | 'user' | 'erp' };
  ownerId: Types.ObjectId;
  ownerType: 'user' | 'erp';
  sourceSystem: string;
  batchId: Types.ObjectId | null;
  submitValid: boolean;
  session: ClientSession;
}

export interface StoreCounts {
  ready: number;
  replaced: number;
  blocked: number;
  failed: number;
}

// Writes the invoices that can be stored, one audit entry each. Runs inside the caller's transaction.
export async function storeCandidates(
  candidates: Candidate[],
  params: StoreParams,
): Promise<{ results: StoredResult[]; counts: StoreCounts }> {
  const counts: StoreCounts = { ready: 0, replaced: 0, blocked: 0, failed: 0 };
  const results: StoredResult[] = [];
  for (const candidate of candidates) {
    const invoice = candidate.invoice;
    if (candidate.outcome === 'rejected' || !invoice) {
      counts.failed += 1;
      results.push({
        index: candidate.index,
        id: null,
        uuid: null,
        status: 'VALIDATION_FAILED',
        saved: false,
        errorCount: candidate.issues.length,
        validation: candidate.issues,
      });
      continue;
    }
    if (candidate.outcome === 'duplicate_blocked') {
      counts.blocked += 1;
      results.push({
        index: candidate.index,
        id: null,
        uuid: null,
        status: 'DUPLICATE',
        saved: false,
        errorCount: 1,
        validation: [
          {
            ruleId: 'ING-DUPLICATE',
            severity: 'error',
            path: 'docNumber',
            message: candidate.message ?? BLOCKED_MESSAGE,
          },
        ],
      });
      continue;
    }

    const status = candidate.ruleErrors
      ? ('VALIDATION_FAILED' as const)
      : params.submitValid
        ? ('QUEUED' as const)
        : ('READY' as const);
    const sellerTrn = invoice.seller.trn ?? '';
    const validation = candidate.issues;
    let id: Types.ObjectId;
    let uuid: string;
    let ownerForAudit: Types.ObjectId;
    if (candidate.outcome === 'replace' && candidate.existingId) {
      const doc = await Document.findById(candidate.existingId).session(params.session);
      if (!doc) {
        throw new HttpError(
          409,
          'changed',
          'A document changed while the file was imported. Run the pre-check again.',
        );
      }
      doc.set({
        ...documentFields(invoice, params.companyId, sellerTrn, {
          partyDetailsRequired: candidate.partyDetailsRequired,
        }),
        status,
        validation,
        batchId: params.batchId,
        sourceSystem: params.sourceSystem,
      });
      await doc.save({ session: params.session });
      id = doc._id;
      uuid = doc.uuid;
      ownerForAudit = doc.ownerId;
      counts.replaced += 1;
    } else {
      const [doc] = await Document.create(
        [
          {
            ...documentFields(invoice, params.companyId, sellerTrn, {
              partyDetailsRequired: candidate.partyDetailsRequired,
            }),
            ownerId: params.ownerId,
            ownerType: params.ownerType,
            status,
            validation,
            sourceSystem: params.sourceSystem,
            batchId: params.batchId,
          },
        ],
        { session: params.session },
      );
      if (!doc) throw new Error('document was not created');
      id = doc._id;
      uuid = doc.uuid;
      ownerForAudit = doc.ownerId;
      if (status === 'VALIDATION_FAILED') counts.failed += 1;
      else counts.ready += 1;
    }

    await writeAudit(
      {
        companyId: String(params.companyId),
        ownerId: String(ownerForAudit),
        actor: { type: params.actor.type, id: params.actor.id, role: params.actor.role },
        action: 'document.ingest',
        target: { type: 'document', id: String(id), label: invoice.docNumber },
        details: { outcome: candidate.outcome, status, to: status, source: params.sourceSystem },
      },
      params.session,
    );
    results.push({
      index: candidate.index,
      id: String(id),
      uuid,
      status,
      saved: true,
      errorCount: validation.filter((issue) => issue.severity === 'error').length,
      validation,
    });
  }
  return { results, counts };
}

// What the user sees for a candidate in the pre-check.
export function displayOutcome(
  c: Candidate,
): 'ready' | 'validation_failed' | 'replace' | 'duplicate_blocked' | 'rejected' {
  if (c.outcome === 'replace' || c.outcome === 'duplicate_blocked' || c.outcome === 'rejected')
    return c.outcome;
  return c.ruleErrors ? 'validation_failed' : 'ready';
}

function summarize(candidates: Candidate[]) {
  const outcomes = candidates.map(displayOutcome);
  return {
    total: candidates.length,
    ready: outcomes.filter((o) => o === 'ready').length,
    failed: outcomes.filter((o) => o === 'validation_failed' || o === 'rejected').length,
    rejected: outcomes.filter((o) => o === 'rejected').length,
    replace: outcomes.filter((o) => o === 'replace').length,
    blocked: outcomes.filter((o) => o === 'duplicate_blocked').length,
  };
}

function previewRow(c: Candidate) {
  return {
    index: c.index,
    row: c.row,
    docNumber: c.docNumber,
    docType: c.docType,
    buyerName: c.buyerName,
    issueDate: c.issueDate,
    total: c.total,
    vatTotal: c.vatTotal,
    outcome: displayOutcome(c),
    issues: c.outcome === 'duplicate_blocked' ? [{ message: c.message ?? BLOCKED_MESSAGE }] : c.issues,
  };
}

export interface UploadOptions {
  format: IngestFormat;
  duplicates: DuplicateMode;
  skipInvalid: boolean;
  submitValid: boolean;
  expectedSha256?: string;
  fileName: string;
  // The system the file came from; "upload:<format>" when not given.
  sourceSystem?: string;
}

export function safeFileName(name: string, format: IngestFormat): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 200);
  return cleaned || `upload.${format}`;
}

// Dry run: parse, check and classify, save nothing. Writes one audit entry.
export async function preview(
  actor: AuthUser,
  companyParam: string | undefined,
  buffer: Buffer,
  options: { format: IngestFormat; duplicates: DuplicateMode },
) {
  const companyId = companyForCreate(actor, companyParam);
  const fileSha256 = sha256Of(buffer);
  const parsed = await parseFile(options.format, buffer);
  let candidates: Candidate[] = [];
  if (parsed.errors.length === 0) {
    candidates = prepare(parsed.items, await participantOf(companyId));
    await classify(candidates, {
      companyId,
      actor: { role: actor.role, id: actor.id },
      duplicates: options.duplicates,
    });
  }
  await writeAudit({
    companyId: String(companyId),
    actor: { type: 'user', id: actor.id, role: actor.role },
    action: 'ingest.preview',
    details: { format: options.format, invoices: candidates.length, fileErrors: parsed.errors.length },
  });
  return {
    fileSha256,
    format: options.format,
    fileErrors: parsed.errors,
    fileWarnings: parsed.warnings,
    invoices: candidates.map(previewRow),
    summary: summarize(candidates),
  };
}

// Upload: the file must be the one that was pre-checked (expectedSha256). Everything is saved in one transaction.
export async function upload(
  actor: AuthUser,
  companyParam: string | undefined,
  buffer: Buffer,
  options: UploadOptions,
) {
  const companyId = companyForCreate(actor, companyParam);
  const fileSha256 = sha256Of(buffer);
  if (!options.expectedSha256) {
    throw new HttpError(
      400,
      'validation_failed',
      'expectedSha256 is required (the value from the pre-check).',
    );
  }
  if (options.expectedSha256.toLowerCase() !== fileSha256) {
    throw new HttpError(
      409,
      'file_changed',
      'The file changed since the pre-check. Run the pre-check again.',
    );
  }

  const parsed = await parseFile(options.format, buffer);
  if (parsed.errors.length > 0) {
    throw new HttpError(422, 'file_invalid', 'The file could not be imported. Nothing was saved.', {
      errors: parsed.errors,
    });
  }
  const candidates = prepare(parsed.items, await participantOf(companyId));
  await classify(candidates, {
    companyId,
    actor: { role: actor.role, id: actor.id },
    duplicates: options.duplicates,
  });

  const rejected = candidates.filter((c) => c.outcome === 'rejected');
  if (rejected.length > 0 && !options.skipInvalid) {
    const errors = rejected.flatMap((c) =>
      c.issues.map((issue) => ({
        row: c.row,
        column: issue.path || null,
        value: null,
        message: issue.message,
        fix: 'Correct the value in the source file and upload again.',
      })),
    );
    throw new HttpError(422, 'file_invalid', 'Some invoices cannot be stored. Nothing was saved.', {
      errors,
    });
  }

  const ownerId = new Types.ObjectId(actor.id);
  const sourceSystem = options.sourceSystem ?? `upload:${options.format}`;
  return withTransaction(async (session) => {
    const [batch] = await Batch.create(
      [
        {
          companyId,
          ownerId,
          ownerType: 'user',
          fileName: options.fileName,
          fileSize: buffer.length,
          sha256: fileSha256,
          format: options.format,
          sourceSystem,
          counts: { total: candidates.length, ready: 0, failed: 0, replaced: 0, duplicates: 0 },
          status: 'imported',
        },
      ],
      { session },
    );
    if (!batch) throw new Error('batch was not created');

    const stored = await storeCandidates(candidates, {
      companyId,
      actor: { type: 'user', id: actor.id, role: actor.role },
      ownerId,
      ownerType: 'user',
      sourceSystem,
      batchId: batch._id,
      submitValid: options.submitValid,
      session,
    });
    batch.counts = {
      total: candidates.length,
      ready: stored.counts.ready,
      failed: stored.counts.failed,
      replaced: stored.counts.replaced,
      duplicates: stored.counts.blocked,
    };
    await batch.save({ session });

    return {
      fileWarnings: parsed.warnings,
      batch: {
        id: String(batch._id),
        fileName: batch.fileName,
        format: batch.format,
        sha256: batch.sha256,
        counts: batch.counts,
        status: batch.status,
      },
      documents: stored.results.map((r) => ({
        id: r.id,
        docNumber: candidates[r.index - 1]?.docNumber ?? '',
        status: r.status,
        errorCount: r.errorCount,
        saved: r.saved,
      })),
    };
  });
}
