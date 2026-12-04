// Read side of the push log. Scope: scopeFilter with the company picked (superadmin) or the own company.
import { DrcPush } from '../models/index.js';
import { parsePushEnvelope } from '../drc/push.js';
import type { EncryptedValue, KeyRing } from '../security/crypto.js';
import { openPushBody } from './drcPushBody.js';
import { scopeFilter, type AuthUser } from '../security/scope.js';
import { notFound, parseObjectId } from './permissions.js';

const LIST_LIMIT = 100;

const SUMMARY = {
  _id: 1,
  companyId: 1,
  kind: 1,
  sender: 1,
  action: 1,
  documentType: 1,
  participantId: 1,
  sha256: 1,
  systemId: 1,
  documentId: 1,
  incomingDocumentId: 1,
  processing: 1,
  receivedAt: 1,
} as const;

export interface PushFilters {
  kind?: string;
  processing?: string;
}

export async function listPushes(actor: AuthUser, companyId: string | undefined, filters: PushFilters) {
  const filter: Record<string, unknown> = { ...scopeFilter(actor, companyId) };
  if (filters.kind) filter.kind = filters.kind;
  if (filters.processing) filter['processing.status'] = filters.processing;
  const rows = await DrcPush.find(filter).select(SUMMARY).sort({ receivedAt: -1 }).limit(LIST_LIMIT).lean();
  return { pushes: rows.map((row) => ({ ...row, id: String(row._id), _id: undefined })) };
}

// The business XML inside a stored push, or null when it cannot be read.
function decodedContent(enc: EncryptedValue | undefined, keys: KeyRing): string | null {
  if (!enc) return null;
  try {
    return parsePushEnvelope(openPushBody(enc, keys)).content || null;
  } catch {
    return null;
  }
}

// One push with its decoded business content (the SOAP body is not returned).
export async function getPush(actor: AuthUser, id: string, companyId: string | undefined, keys: KeyRing) {
  const push = await DrcPush.findOne({ _id: parseObjectId(id), ...scopeFilter(actor, companyId) })
    .select({ ...SUMMARY, rawBodyEnc: 1 })
    .lean();
  if (!push) throw notFound();
  const content = decodedContent(push.rawBodyEnc, keys);
  const { rawBodyEnc: _enc, ...rest } = push;
  return { ...rest, id: String(push._id), _id: undefined, content };
}

// A reprocess is allowed only for a push the actor can see.
export async function assertVisible(actor: AuthUser, id: string): Promise<void> {
  const found = await DrcPush.exists({ _id: parseObjectId(id), ...scopeFilter(actor) });
  if (!found) throw notFound();
}
