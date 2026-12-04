// The PINT AE XML of one document: the stored copy (what was sent), or built now when none is stored yet.
import { Document } from '../models/index.js';
import { buildPintAeXml, type PintInvoice } from '../drc/pintAe.js';
import { scopeFilter, type AuthUser } from '../security/scope.js';
import { HttpError } from '../utils/errors.js';
import { notFound, parseObjectId } from './permissions.js';

export async function documentXml(actor: AuthUser, id: string, companyParam?: string): Promise<string> {
  const doc = await Document.findOne({ _id: parseObjectId(id), ...scopeFilter(actor, companyParam) })
    .select('+payloadXml')
    .lean();
  if (!doc) throw notFound();
  if (doc.payloadXml) return doc.payloadXml;
  try {
    return buildPintAeXml(doc as unknown as PintInvoice);
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'unknown reason';
    throw new HttpError(409, 'not_buildable', `The XML cannot be built yet: ${reason}`);
  }
}
