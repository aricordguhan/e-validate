// Cockpit actions on many documents at once, the SAP DRC status read and the cancel refusal.
// Each document goes through the same service as the single-document action, so every rule and every scope check
// applies to each one. A document the actor may not see gives a per-document 404, not a failed batch.
import { HttpError } from '../utils/errors.js';
import { discardDocument, getDocument, revalidateDocument } from './documentService.js';
import { submitDocument } from './submitService.js';
import type { AuthUser } from '../security/scope.js';

export const BULK_LIMIT = 100;

// Old app (authority/drc.js): SAP DRC does not cancel an invoice. The correction is a credit note.
export const CANCEL_MESSAGE = 'Cancel in SAP DRC directly; UAE corrections are made with a credit note.';

export type BulkAction = 'submit' | 'revalidate' | 'discard' | 'cancel';

export interface BulkResult {
  id: string;
  ok: boolean;
  code?: string;
  message?: string;
}

export function cancelNotSupported(): HttpError {
  return new HttpError(422, 'not_supported', CANCEL_MESSAGE);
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
      else throw cancelNotSupported();
      results.push({ id, ok: true });
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      results.push({ id, ok: false, code: err.code, message: err.message });
    }
  }
  return { results };
}

// The status of a document as this app knows it. SAP DRC is not polled: the result arrives as a push.
export async function checkStatus(actor: AuthUser, id: string, companyParam?: string) {
  const doc = await getDocument(actor, id, companyParam);
  let note: string;
  if (doc.ftaVerdict) note = 'The tax authority has given its verdict. The document is final.';
  else if (doc.status === 'SUBMITTED' || doc.status === 'QUEUED')
    note = 'Sent to SAP DRC. The result arrives by a push; the status is not polled.';
  else note = 'Not sent yet.';
  return { id: doc.id, status: doc.status, ftaVerdict: doc.ftaVerdict, note };
}

// Cancel: the document is checked for scope first (404 when it is not visible), then refused as the old app does.
export async function cancelDocument(actor: AuthUser, id: string, companyParam?: string): Promise<never> {
  await getDocument(actor, id, companyParam);
  throw cancelNotSupported();
}
