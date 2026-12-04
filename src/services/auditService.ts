import type { AuditAction, ActorType, Role } from '../shared/index.js';
import type { ClientSession } from 'mongoose';
import { AuditLog } from '../models/index.js';

export interface AuditInput {
  companyId: string | null;
  ownerId?: string | null;
  actor: { type: ActorType; id: string; role?: Role | 'system' | 'erp' | 'drc' | null };
  action: AuditAction;
  target?: { type: string; id: string; label?: string };
  details?: Record<string, string | number | boolean | null>;
  ip?: string;
}

// Every security-relevant action writes one entry. Never put e-mail addresses, passwords or tokens here.
// Pass a session to write the entry inside the same transaction as the change it records.
export async function writeAudit(input: AuditInput, session?: ClientSession): Promise<void> {
  await AuditLog.create(
    [
      {
        companyId: input.companyId,
        ownerId: input.ownerId ?? null,
        actor: { type: input.actor.type, id: input.actor.id, role: input.actor.role ?? null },
        action: input.action,
        target: input.target
          ? { type: input.target.type, id: input.target.id, label: input.target.label }
          : undefined,
        details: input.details ?? {},
        ip: input.ip,
        at: new Date(),
      },
    ],
    { session },
  );
}
