// ERP systems (source systems) and their API keys. A key is shown once; only its keyed hash is stored.
import { Types } from 'mongoose';
import { ErpSystem } from '../models/index.js';
import { apiKeyHash, generateApiKey } from '../security/hashing.js';
import type { AuthUser } from '../security/scope.js';
import { HttpError } from '../utils/errors.js';
import { writeAudit } from './auditService.js';
import { companyForCreate, notFound, parseObjectId } from './permissions.js';
import type { AuthSettings } from './authService.js';

export function erpDto(system: {
  _id: Types.ObjectId;
  name: string;
  type?: string | null;
  keyPrefix: string;
  status: string;
  autoSubmit?: boolean | null;
  lastUsedAt?: Date | null;
  keyChangedAt?: Date | null;
  createdAt?: Date;
}) {
  return {
    id: String(system._id),
    name: system.name,
    type: system.type ?? 'Other',
    keyPrefix: system.keyPrefix,
    status: system.status,
    autoSubmit: system.autoSubmit === true,
    lastUsedAt: system.lastUsedAt ? system.lastUsedAt.toISOString() : null,
    keyChangedAt: system.keyChangedAt ? system.keyChangedAt.toISOString() : null,
    createdAt: system.createdAt ? system.createdAt.toISOString() : null,
  };
}

// Scope: an admin's own company; a superadmin's picked company (or all).
function erpScope(actor: AuthUser, companyId?: string): Record<string, unknown> {
  if (actor.role === 'superadmin') return companyId ? { companyId: parseObjectId(companyId) } : {};
  return { companyId: parseObjectId(actor.companyId ?? '') };
}

async function findErp(actor: AuthUser, id: string, companyId?: string) {
  const system = await ErpSystem.findOne({ _id: parseObjectId(id), ...erpScope(actor, companyId) });
  if (!system) throw notFound();
  return system;
}

export async function listErpSystems(actor: AuthUser, companyId?: string) {
  const systems = await ErpSystem.find(erpScope(actor, companyId)).sort({ name: 1 }).lean();
  return { items: systems.map(erpDto) };
}

export async function createErpSystem(
  actor: AuthUser,
  name: string,
  type: 'SAP' | 'Oracle' | 'Microsoft' | 'Other' | undefined,
  companyId: string | undefined,
  settings: AuthSettings,
) {
  const company = companyForCreate(actor, companyId);
  const generated = generateApiKey();
  const system = await ErpSystem.create({
    companyId: company,
    name,
    type: type ?? 'Other',
    keyHash: apiKeyHash(generated.key, settings.apiKeyPepper),
    keyPrefix: generated.prefix,
    status: 'active',
    createdBy: new Types.ObjectId(actor.id),
  });
  await writeAudit({
    companyId: String(company),
    actor: { type: 'user', id: actor.id, role: actor.role },
    action: 'erp.create',
    target: { type: 'erp', id: String(system._id), label: name },
    details: { type: system.type },
  });
  return { erpSystem: erpDto(system), apiKey: generated.key };
}

export async function renameErpSystem(actor: AuthUser, id: string, name: string, companyId?: string) {
  const system = await findErp(actor, id, companyId);
  system.name = name;
  await system.save();
  await writeAudit({
    companyId: String(system.companyId),
    actor: { type: 'user', id: actor.id, role: actor.role },
    action: 'erp.update',
    target: { type: 'erp', id: String(system._id), label: name },
  });
  return erpDto(system);
}

// Auto-submit per ERP system: valid documents it sends are queued for SAP DRC on intake.
export async function setErpAutoSubmit(actor: AuthUser, id: string, autoSubmit: boolean, companyId?: string) {
  const system = await findErp(actor, id, companyId);
  system.autoSubmit = autoSubmit;
  await system.save();
  await writeAudit({
    companyId: String(system.companyId),
    actor: { type: 'user', id: actor.id, role: actor.role },
    action: 'erp.update',
    target: { type: 'erp', id: String(system._id), label: system.name },
    details: { autoSubmit: autoSubmit ? 'on' : 'off' },
  });
  return erpDto(system);
}

export async function rotateErpKey(
  actor: AuthUser,
  id: string,
  companyId: string | undefined,
  settings: AuthSettings,
) {
  const system = await findErp(actor, id, companyId);
  if (system.status === 'revoked')
    throw new HttpError(409, 'revoked', 'This source system is disabled. Re-create it to get a key.');
  const generated = generateApiKey();
  system.keyHash = apiKeyHash(generated.key, settings.apiKeyPepper);
  system.keyPrefix = generated.prefix;
  system.keyChangedAt = new Date();
  await system.save();
  await writeAudit({
    companyId: String(system.companyId),
    actor: { type: 'user', id: actor.id, role: actor.role },
    action: 'erp.key_rotate',
    target: { type: 'erp', id: String(system._id), label: system.name },
  });
  return { erpSystem: erpDto(system), apiKey: generated.key };
}

export async function revokeErpSystem(actor: AuthUser, id: string, companyId?: string) {
  const system = await findErp(actor, id, companyId);
  if (system.status !== 'revoked') {
    system.status = 'revoked';
    system.revokedBy = new Types.ObjectId(actor.id);
    await system.save();
    await writeAudit({
      companyId: String(system.companyId),
      actor: { type: 'user', id: actor.id, role: actor.role },
      action: 'erp.revoke',
      target: { type: 'erp', id: String(system._id), label: system.name },
    });
  }
  return erpDto(system);
}
