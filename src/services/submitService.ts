// Cockpit: send a document to SAP DRC (READY -> QUEUED) or retry a failed one (ERROR -> QUEUED).
// The worker does the sending. Scope: the same rule as every cockpit lookup.
import { Document } from '../models/index.js';
import { scopeFilter, type AuthUser } from '../security/scope.js';
import { HttpError } from '../utils/errors.js';
import { writeAudit } from './auditService.js';
import { notFound, parseObjectId } from './permissions.js';

const ENDPOINT = /^0235:\d{10}$/;

async function loadScoped(actor: AuthUser, id: string, companyParam?: string) {
  const doc = await Document.findOne({ _id: parseObjectId(id), ...scopeFilter(actor, companyParam) });
  if (!doc) throw notFound();
  return doc;
}

async function queue(
  actor: AuthUser,
  doc: NonNullable<Awaited<ReturnType<typeof loadScoped>>>,
  from: string,
  resubmit: boolean,
) {
  // Sending needs both endpoints (0235:<TIN>). The rule is a warning, so a document can be READY without a buyer endpoint;
  // refusing here tells the user why, instead of an ERROR after the worker has tried.
  const sellerEndpoint = (doc.seller as { endpointId?: string } | undefined)?.endpointId ?? '';
  const buyerEndpoint = (doc.buyer as { endpointId?: string } | undefined)?.endpointId ?? '';
  if (!ENDPOINT.test(sellerEndpoint) || !ENDPOINT.test(buyerEndpoint)) {
    throw new HttpError(
      409,
      'not_sendable',
      'Seller and buyer need endpoint IDs (0235:<TIN>) before the document can be sent.',
    );
  }
  if (doc.lockedAt || doc.ftaVerdict) {
    throw new HttpError(
      409,
      'locked',
      'The tax authority has given its verdict. This document is final and cannot be sent again.',
    );
  }
  if (doc.status !== from) {
    throw new HttpError(
      409,
      'not_submittable',
      `Only a document in status ${from} can be ${resubmit ? 'sent again' : 'submitted'}.`,
    );
  }
  // Atomic on the status: two requests cannot both queue the same document.
  const result = await Document.updateOne(
    { _id: doc._id, status: from },
    {
      $set: {
        status: 'QUEUED',
        'submission.attempts': 0,
        'submission.nextAttemptAt': new Date(),
        'submission.lockedUntil': null,
        'submission.lastError': null,
      },
    },
  );
  if (result.modifiedCount !== 1)
    throw new HttpError(409, 'not_submittable', 'The document changed. Reload and try again.');
  await writeAudit({
    companyId: String(doc.companyId),
    ownerId: String(doc.ownerId),
    actor: { type: 'user', id: actor.id, role: actor.role },
    action: 'document.submit',
    target: { type: 'document', id: String(doc._id), label: doc.docNumber },
    details: { from, to: 'QUEUED', resubmit: resubmit ? 'yes' : 'no' },
  });
  return { id: String(doc._id), status: 'QUEUED' as const };
}

export async function submitDocument(actor: AuthUser, id: string, companyParam?: string) {
  const doc = await loadScoped(actor, id, companyParam);
  return queue(actor, doc, 'READY', false);
}

export async function resubmitDocument(actor: AuthUser, id: string, companyParam?: string) {
  const doc = await loadScoped(actor, id, companyParam);
  return queue(actor, doc, 'ERROR', true);
}
