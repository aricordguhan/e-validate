// Supplier invoices received through DRC. Read-only here: they are never submitted by this app.
import { IncomingDocument } from '../models/index.js';
import { scopeFilter, type AuthUser } from '../security/scope.js';
import { notFound, parseObjectId } from './permissions.js';

const LIST_LIMIT = 100;

export async function listIncoming(actor: AuthUser, companyId: string | undefined) {
  const rows = await IncomingDocument.find({ ...scopeFilter(actor, companyId) })
    .select('-payloadXml')
    .sort({ receivedAt: -1 })
    .limit(LIST_LIMIT)
    .lean();
  return { incoming: rows.map((row) => ({ ...row, id: String(row._id), _id: undefined })) };
}

export async function getIncoming(actor: AuthUser, id: string, companyId: string | undefined) {
  const row = await IncomingDocument.findOne({ _id: parseObjectId(id), ...scopeFilter(actor, companyId) })
    .select('-payloadXml')
    .lean();
  if (!row) throw notFound();
  return { ...row, id: String(row._id), _id: undefined };
}
