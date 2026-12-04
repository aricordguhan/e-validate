// The timeline of one document: its audit entries and the DRC pushes that matched it, in time order.
import { AuditLog, Document, DrcPush } from '../models/index.js';
import { scopeFilter, type AuthUser } from '../security/scope.js';
import { notFound, parseObjectId } from './permissions.js';

interface TimelineEvent {
  at: string;
  kind: 'audit' | 'drc';
  actor: string;
  action: string;
  summary: string;
}

export async function documentHistory(
  actor: AuthUser,
  id: string,
  companyParam?: string,
): Promise<{ events: TimelineEvent[] }> {
  const doc = await Document.findOne({ _id: parseObjectId(id), ...scopeFilter(actor, companyParam) })
    .select('_id companyId')
    .lean();
  if (!doc) throw notFound();

  const [audits, pushes] = await Promise.all([
    AuditLog.find({ companyId: doc.companyId, 'target.type': 'document', 'target.id': String(doc._id) })
      .sort({ at: 1 })
      .lean(),
    DrcPush.find({ documentId: doc._id })
      .select('kind action processing receivedAt')
      .sort({ receivedAt: 1 })
      .lean(),
  ]);

  const events: TimelineEvent[] = [
    ...audits.map((entry) => ({
      at: entry.at.toISOString(),
      kind: 'audit' as const,
      actor: entry.actor?.role
        ? `${entry.actor.type} (${entry.actor.role})`
        : (entry.actor?.type ?? 'system'),
      action: entry.action,
      summary: summaryOf(entry.action, entry.details as Record<string, unknown>),
    })),
    ...pushes.map((push) => ({
      at: push.receivedAt.toISOString(),
      kind: 'drc' as const,
      actor: 'SAP DRC',
      action: `drc.push.${push.kind}`,
      summary: `${push.kind} push, ${push.processing?.status ?? 'processed'}`,
    })),
  ];
  events.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return { events };
}

// A short line for the timeline. Details hold field names and status words only (never values with secrets).
function summaryOf(action: string, details: Record<string, unknown>): string {
  const status = typeof details.status === 'string' ? ` → ${details.status}` : '';
  const result = typeof details.result === 'string' ? `: ${details.result}` : '';
  return `${action}${status}${result}`;
}
