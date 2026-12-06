// Cockpit actions on many documents at once, the SAP DRC status read and the cancel refusal.
// Each document goes through the same service as the single-document action, so every rule and every scope check
// applies to each one. A document the actor may not see gives a per-document 404, not a failed batch.
import { HttpError } from '../utils/errors.js';
import { Document } from '../models/index.js';
import { scopeFilter } from '../security/scope.js';
import { writeAudit } from './auditService.js';
import { notFound, parseObjectId } from './permissions.js';
import { applyDocumentFix, discardDocument, revalidateDocument } from './documentService.js';
import { submitDocument } from './submitService.js';
import type { AuthUser } from '../security/scope.js';

export const BULK_LIMIT = 100;

// Old app (service.js cancel, countries/AE.js cancelWindowHours: 0): the UAE does not allow cancellation.
export const CANCEL_MESSAGE =
  'United Arab Emirates (Peppol PINT AE (5-corner, via ASP)) does not allow cancellation; issue a credit note instead';
// Old app (service.js refresh): written when a status check finds no result yet, because SAP DRC is not polled.
export const STATUS_CHECKED_NOTE =
  'Waiting for the result that SAP DRC pushes back (this connector does not poll)';

export type BulkAction = 'submit' | 'revalidate' | 'discard' | 'cancel' | 'fixes' | 'check';

export interface BulkResult {
  id: string;
  ok: boolean;
  code?: string;
  message?: string;
}

// Apply suggested fixes (old app bulk action): every fix the document's issues offer, one after the other, through
// the single-fix service. A fix that no longer applies after an earlier one is skipped.
async function applyAllFixes(actor: AuthUser, id: string, companyParam?: string): Promise<void> {
  const doc = await Document.findOne({ _id: parseObjectId(id), ...scopeFilter(actor, companyParam) })
    .select('validation')
    .lean();
  if (!doc) throw notFound();
  const fixIds = [
    ...new Set(
      (doc.validation ?? []).map((issue) => issue.fix?.id).filter((fixId): fixId is string => Boolean(fixId)),
    ),
  ];
  if (fixIds.length === 0) throw new HttpError(409, 'no_fixes', 'This document has no suggested fixes.');
  for (const fixId of fixIds) {
    try {
      await applyDocumentFix(actor, id, fixId, companyParam);
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 404) throw err;
    }
  }
}

export function cancelNotSupported(): HttpError {
  return new HttpError(409, 'cancel_not_allowed', CANCEL_MESSAGE);
}

export async function bulkDocuments(
  actor: AuthUser,
  action: BulkAction,
  ids: string[],
  reason: string | undefined,
  companyParam?: string,
): Promise<{ results: BulkResult[] }> {
  const results: BulkResult[] = [];
  for (const id of ids) {
    try {
      if (action === 'submit') await submitDocument(actor, id, companyParam);
      else if (action === 'revalidate') await revalidateDocument(actor, id, companyParam);
      else if (action === 'discard') await discardDocument(actor, id, reason, companyParam);
      else if (action === 'fixes') await applyAllFixes(actor, id, companyParam);
      // A document that is not SUBMITTED gets a 409 here; that is reported on its row only.
      else if (action === 'check') await checkStatus(actor, id, companyParam);
      else throw cancelNotSupported();
      results.push({ id, ok: true });
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      results.push({ id, ok: false, code: err.code, message: err.message });
    }
  }
  return { results };
}

// Check status (old app service.js refresh): only a SUBMITTED document, otherwise 409 with the old message.
// SAP DRC is not polled (SOAP mode: the result arrives by push), so the check writes a STATUS_CHECKED audit entry.
export async function checkStatus(actor: AuthUser, id: string, companyParam?: string) {
  const doc = await Document.findOne({ _id: parseObjectId(id), ...scopeFilter(actor, companyParam) })
    .select('companyId ownerId docNumber status ftaVerdict')
    .lean();
  if (!doc) throw notFound();
  if (doc.status !== 'SUBMITTED') {
    throw new HttpError(409, 'not_submitted', `Cannot refresh a document in status ${doc.status}`);
  }
  await writeAudit({
    companyId: String(doc.companyId),
    ownerId: String(doc.ownerId),
    actor: { type: 'user', id: actor.id, role: actor.role },
    action: 'document.status_checked',
    target: { type: 'document', id: String(doc._id), label: doc.docNumber },
    details: { from: doc.status, to: doc.status, note: STATUS_CHECKED_NOTE },
  });
  return {
    id: String(doc._id),
    status: doc.status,
    ftaVerdict: doc.ftaVerdict ?? null,
    note: STATUS_CHECKED_NOTE,
  };
}

// Cancel: the document is checked for scope first (404 when it is not visible), then refused as the old app does.
export async function cancelDocument(actor: AuthUser, id: string, companyParam?: string): Promise<never> {
  const found = await Document.exists({ _id: parseObjectId(id), ...scopeFilter(actor, companyParam) });
  if (!found) throw notFound();
  throw cancelNotSupported();
}
