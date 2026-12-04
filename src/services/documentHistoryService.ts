// The timeline of one document: its audit entries and the DRC pushes that matched it, in time order.
// Each entry names its actor the way the Cockpit shows it, and carries the status it moved from and to.
import { AuditLog, Document, DrcPush } from '../models/index.js';
import { scopeFilter, type AuthUser } from '../security/scope.js';
import { notFound, parseObjectId } from './permissions.js';

export interface TimelineEvent {
  at: string;
  kind: 'audit' | 'drc';
  actor: string;
  action: string;
  summary: string;
  fromStatus: string | null;
  toStatus: string | null;
  reason: string | null;
}

const ROLE_LABELS: Record<string, string> = {
  superadmin: 'super admin',
  admin: 'admin',
  controller: 'controller',
  user: 'user',
};

// Only the words and short values the timeline shows; never a secret or a payload.
function text(value: unknown, max = 200): string | null {
  return typeof value === 'string' && value ? value.slice(0, max) : null;
}

function senderLabel(sender: unknown): string {
  if (sender === 'fta') return 'fta';
  if (sender === 'buyer') return 'buyer access point';
  return 'sap-drc';
}

// Who did it: a person by role, the ERP system, the system itself, SAP DRC, the FTA or a buyer's access point.
export function actorLabel(
  actor: { type?: string | null; role?: string | null } | null | undefined,
  details: Record<string, unknown>,
): string {
  if (actor?.type === 'user') return ROLE_LABELS[actor.role ?? ''] ?? 'user';
  if (actor?.type === 'erp') return 'ERP';
  if (actor?.type === 'drc') return senderLabel(details.sender);
  return 'system';
}

function summaryOf(action: string, details: Record<string, unknown>): string {
  const to = text(details.to, 40) ?? text(details.status, 40);
  const status = to ? ` → ${to}` : '';
  const result = text(details.result, 300);
  return `${action}${status}${result ? `: ${result}` : ''}`;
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
      .select('kind action processing receivedAt sender')
      .sort({ receivedAt: 1 })
      .lean(),
  ]);

  const events: TimelineEvent[] = [
    ...audits.map((entry) => {
      const details = (entry.details ?? {}) as Record<string, unknown>;
      return {
        at: entry.at.toISOString(),
        kind: 'audit' as const,
        actor: actorLabel(entry.actor, details),
        action: entry.action,
        summary: summaryOf(entry.action, details),
        fromStatus: text(details.from, 40),
        toStatus: text(details.to, 40) ?? text(details.status, 40),
        reason: text(details.reason),
      };
    }),
    ...pushes.map((push) => ({
      at: push.receivedAt.toISOString(),
      kind: 'drc' as const,
      actor: senderLabel(push.sender),
      action: `drc.push.${push.kind}`,
      summary: `${push.kind} push, ${push.processing?.status ?? 'processed'}`,
      fromStatus: null,
      toStatus: null,
      reason: text(push.processing?.error),
    })),
  ];
  events.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return { events };
}
