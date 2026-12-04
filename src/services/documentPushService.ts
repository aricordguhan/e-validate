// The SAP DRC messages of one document (the Attachments tab) and their content.
// Scope: the document is looked up with scopeFilter(actor, companyParam) first; a document the actor cannot see is 404,
// and so is a message that belongs to another document.
import { Document, DrcPush } from '../models/index.js';
import { parsePushEnvelope } from '../drc/push.js';
import type { KeyRing } from '../security/crypto.js';
import { scopeFilter, type AuthUser } from '../security/scope.js';
import { HttpError } from '../utils/errors.js';
import { openPushBody } from './drcPushBody.js';
import { notFound, parseObjectId } from './permissions.js';

const LIST_LIMIT = 200;

async function visibleDocument(actor: AuthUser, id: string, companyParam?: string) {
  const doc = await Document.findOne({ _id: parseObjectId(id), ...scopeFilter(actor, companyParam) })
    .select('_id docNumber')
    .lean();
  if (!doc) throw notFound();
  return doc;
}

export async function listDocumentPushes(actor: AuthUser, id: string, companyParam?: string) {
  const doc = await visibleDocument(actor, id, companyParam);
  const rows = await DrcPush.find({ documentId: doc._id })
    .select({ kind: 1, sender: 1, action: 1, documentType: 1, bodyBytes: 1, processing: 1, receivedAt: 1 })
    .sort({ receivedAt: 1 })
    .limit(LIST_LIMIT)
    .lean();
  return {
    pushes: rows.map((row) => ({
      id: String(row._id),
      kind: row.kind,
      sender: row.sender ?? null,
      action: row.action ?? null,
      documentType: row.documentType ?? null,
      bytes: row.bodyBytes ?? null,
      status: row.processing?.status ?? 'processed',
      receivedAt: row.receivedAt.toISOString(),
    })),
  };
}

// The business XML of one message of this document. fileName is for the download.
export async function documentPushContent(
  actor: AuthUser,
  id: string,
  pushId: string,
  keys: KeyRing,
  companyParam?: string,
): Promise<{ content: string; fileName: string }> {
  const doc = await visibleDocument(actor, id, companyParam);
  const push = await DrcPush.findOne({ _id: parseObjectId(pushId), documentId: doc._id })
    .select('+rawBodyEnc kind')
    .lean();
  if (!push?.rawBodyEnc) throw notFound();
  let content: string;
  try {
    content = parsePushEnvelope(openPushBody(push.rawBodyEnc, keys)).content;
  } catch {
    throw new HttpError(422, 'unreadable', 'The message could not be read.');
  }
  if (!content) throw new HttpError(404, 'no_content', 'This message has no business content.');
  return { content, fileName: `${doc.docNumber}-${push.kind}.xml`.replace(/[^A-Za-z0-9._-]/g, '_') };
}
