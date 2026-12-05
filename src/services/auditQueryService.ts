// The audit trail. Scope: super admin all (or the company picked), admin and controller their company,
// user only entries about its own documents (ownerId = the user).
import { ACTOR_TYPES, AUDIT_ACTIONS } from '../shared/index.js';
import { AuditLog } from '../models/index.js';
import { scopeFilter, type AuthUser } from '../security/scope.js';
import { parsePage } from '../utils/pagination.js';
import { oneOf, optionalText } from '../utils/query.js';
import { actorLabel } from './documentHistoryService.js';

function statusText(value: unknown): string | null {
  return typeof value === 'string' && value ? value.slice(0, 40) : null;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export async function listAudit(
  actor: AuthUser,
  companyParam: string | undefined,
  query: Record<string, unknown>,
) {
  const page = parsePage(query);
  const filter: Record<string, unknown> = { ...scopeFilter(actor, companyParam) };
  // A user sees entries about its own documents only (not its own sign-ins or other account events).
  if (actor.role === 'user') filter['target.type'] = 'document';
  const action = oneOf(query.action, AUDIT_ACTIONS);
  if (action) filter.action = action;
  const targetId = optionalText(query.targetId, 60);
  if (targetId) filter['target.id'] = targetId;
  // Document filter: the document ID, as the old app offered it.
  const documentId = optionalText(query.documentId, 60);
  if (documentId) {
    filter['target.type'] = 'document';
    filter['target.id'] = documentId;
  }
  const actorType = oneOf(query.actorType, ACTOR_TYPES);
  if (actorType) filter['actor.type'] = actorType;
  const actorId = optionalText(query.actorId, 60);
  if (actorId) filter['actor.id'] = actorId;
  const from = optionalText(query.from, 10);
  const to = optionalText(query.to, 10);
  if (from && DATE.test(from)) filter.at = { ...(filter.at as object), $gte: new Date(from) };
  if (to && DATE.test(to)) filter.at = { ...(filter.at as object), $lte: new Date(`${to}T23:59:59Z`) };

  const [rows, total] = await Promise.all([
    AuditLog.find(filter).sort({ at: -1 }).skip(page.skip).limit(page.pageSize).lean(),
    AuditLog.countDocuments(filter),
  ]);
  return {
    items: rows.map((row) => ({
      id: String(row._id),
      at: row.at.toISOString(),
      companyId: row.companyId ? String(row.companyId) : null,
      action: row.action,
      actor: { type: row.actor?.type, id: row.actor?.id, role: row.actor?.role ?? null },
      target: {
        type: row.target?.type ?? null,
        id: row.target?.id ?? null,
        label: row.target?.label ?? null,
      },
      details: row.details ?? {},
      actorLabel: actorLabel(row.actor, (row.details ?? {}) as Record<string, unknown>),
      fromStatus: statusText((row.details as Record<string, unknown> | undefined)?.from),
      toStatus:
        statusText((row.details as Record<string, unknown> | undefined)?.to) ??
        statusText((row.details as Record<string, unknown> | undefined)?.status),
    })),
    page: page.page,
    pageSize: page.pageSize,
    total,
  };
}
