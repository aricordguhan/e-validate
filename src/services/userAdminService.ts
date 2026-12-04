// User administration. Scope: an admin sees its own company; a superadmin sees all or the picked company.
// Controllers and users see only themselves. Admins may manage controllers and users, never admins.
import { Types, type QueryFilter } from 'mongoose';
import type { UserCreateBody, UserUpdateSchema } from '../shared/index.js';
import type { z } from 'zod';
import { Company, User } from '../models/index.js';
import type { UserDoc } from '../models/user.js';
import { decryptValue, encryptValue } from '../security/crypto.js';
import { emailHash, hashPassword, normalizeEmail } from '../security/hashing.js';
import type { AuthUser } from '../security/scope.js';
import { HttpError } from '../utils/errors.js';
import type { Page } from '../utils/pagination.js';
import { writeAudit } from './auditService.js';
import { revokeAllSessions, type AuthSettings } from './authService.js';
import { companyForCreate, forbidden, notFound, parseObjectId } from './permissions.js';
import { toPublicUser, type UserRecord } from './userService.js';

type UserUpdate = z.infer<typeof UserUpdateSchema>;

const ADMIN_MANAGEABLE = ['controller', 'user'] as const;

// Scope for the users collection. Not scopeFilter(): users have no ownerId field.
function usersScope(actor: AuthUser, companyId?: string): QueryFilter<UserDoc> {
  if (actor.role === 'superadmin') return companyId ? { companyId: parseObjectId(companyId) } : {};
  return { companyId: parseObjectId(actor.companyId ?? '') };
}

// Finds one user the actor may see; null when the actor has no right to see it (the route answers 404).
export async function findUserForActor(actor: AuthUser, id: string, companyId?: string) {
  const oid = parseObjectId(id);
  if (actor.role === 'superadmin')
    return User.findOne({ _id: oid, ...usersScope(actor, companyId) }).select('+passwordHash');
  if (actor.role === 'admin')
    return User.findOne({ _id: oid, companyId: parseObjectId(actor.companyId ?? '') });
  if (String(oid) === actor.id)
    return User.findOne({ _id: oid, companyId: parseObjectId(actor.companyId ?? '') });
  return null;
}

// Admins may not touch admins or superadmins. A superadmin may touch anyone.
function assertCanManage(actor: AuthUser, target: { role: string }): void {
  if (actor.role === 'superadmin') return;
  if (actor.role !== 'admin' || !(ADMIN_MANAGEABLE as readonly string[]).includes(target.role)) {
    throw forbidden('Only a superadmin can manage this account.');
  }
}

// Never leave a company without an active admin, and never leave the platform without an active superadmin.
async function assertNotLastActiveAdmin(target: {
  role: string;
  companyId?: Types.ObjectId | null;
}): Promise<void> {
  if (target.role === 'superadmin') {
    const count = await User.countDocuments({ role: 'superadmin', status: 'active' });
    if (count <= 1)
      throw new HttpError(409, 'last_superadmin', 'This is the last active superadmin. Add another first.');
  } else if (target.role === 'admin') {
    const count = await User.countDocuments({ companyId: target.companyId, role: 'admin', status: 'active' });
    if (count <= 1)
      throw new HttpError(
        409,
        'last_admin',
        'This is the last active admin of the company. Add another first.',
      );
  }
}

// e-mail for display: first letter and domain only.
function maskEmail(email: string): string {
  const [local = '', domain = ''] = email.split('@');
  return `${local.slice(0, 1)}***@${domain}`;
}

export function toUserDetail(user: UserDoc & { _id: Types.ObjectId }, settings: AuthSettings) {
  const base = toPublicUser(user as unknown as UserRecord, settings.userDataKeys);
  return {
    ...base,
    phone: user.phone ? decryptValue(user.phone, settings.userDataKeys) : null,
    createdAt: user.createdAt ? user.createdAt.toISOString() : null,
  };
}

export async function listUsers(
  actor: AuthUser,
  companyId: string | undefined,
  filter: { role?: string; status?: string; q?: string },
  page: Page,
  settings: AuthSettings,
) {
  const query: QueryFilter<UserDoc> = { ...usersScope(actor, companyId) };
  if (filter.role) query.role = filter.role as UserDoc['role'];
  if (filter.status) query.status = filter.status as UserDoc['status'];

  // Names and e-mail addresses are encrypted, so a text search decrypts and filters in memory.
  // The scope above keeps this to one company; the cap protects memory on very large companies.
  const rows = await User.find(query).sort({ createdAt: 1 }).limit(5000).lean();
  const needle = filter.q?.trim().toLowerCase();
  const matching = rows
    .map((row) => ({
      row,
      email: decryptValue(row.email, settings.userDataKeys),
      name: decryptValue(row.fullName, settings.userDataKeys),
    }))
    .filter(
      ({ email, name }) =>
        !needle || email.toLowerCase().includes(needle) || name.toLowerCase().includes(needle),
    );

  const items = matching.slice(page.skip, page.skip + page.pageSize).map(({ row, name, email }) => ({
    id: String(row._id),
    role: row.role,
    companyId: row.companyId ? String(row.companyId) : null,
    fullName: name,
    emailMasked: maskEmail(email),
    status: row.status,
    lastLoginAt: row.lastLoginAt ? row.lastLoginAt.toISOString() : null,
  }));
  return { items, page: page.page, pageSize: page.pageSize, total: matching.length };
}

export async function createUser(actor: AuthUser, body: UserCreateBody, settings: AuthSettings) {
  if (body.companyId && actor.role !== 'superadmin') {
    throw new HttpError(
      400,
      'validation_failed',
      'companyId is not allowed here: the company comes from your account.',
    );
  }
  if (actor.role === 'admin' && !(ADMIN_MANAGEABLE as readonly string[]).includes(body.role)) {
    throw forbidden('An admin can create only controller and user accounts.');
  }

  let companyId: Types.ObjectId | null = null;
  if (body.role !== 'superadmin') {
    companyId = companyForCreate(actor, body.companyId);
    if (!(await Company.exists({ _id: companyId }))) throw notFound();
  } else if (actor.role !== 'superadmin') {
    throw forbidden('Only a superadmin can create a superadmin.');
  }

  const user = await User.create({
    role: body.role,
    companyId,
    emailHash: emailHash(normalizeEmail(body.email), settings.emailHashPepper),
    email: encryptValue(normalizeEmail(body.email), settings.userDataKeys),
    fullName: encryptValue(body.fullName, settings.userDataKeys),
    phone: body.phone ? encryptValue(body.phone, settings.userDataKeys) : undefined,
    passwordHash: await hashPassword(body.tempPassword),
    status: 'active',
    mustChangePassword: true,
    createdBy: new Types.ObjectId(actor.id),
  });

  await writeAudit({
    companyId: companyId ? String(companyId) : null,
    ownerId: String(user._id),
    actor: { type: 'user', id: actor.id, role: actor.role },
    action: 'user.create',
    target: { type: 'user', id: String(user._id) },
    details: { role: body.role },
  });
  return toUserDetail(user, settings);
}

export async function getUser(
  actor: AuthUser,
  id: string,
  companyId: string | undefined,
  settings: AuthSettings,
) {
  const user = await findUserForActor(actor, id, companyId);
  if (!user) throw notFound();
  return toUserDetail(user, settings);
}

export async function updateUser(
  actor: AuthUser,
  id: string,
  companyId: string | undefined,
  body: UserUpdate,
  settings: AuthSettings,
) {
  const user = await findUserForActor(actor, id, companyId);
  if (!user) throw notFound();

  const isSelf = String(user._id) === actor.id;
  if (isSelf) {
    if (body.role !== undefined) throw forbidden('You cannot change your own role.');
  } else {
    assertCanManage(actor, user);
  }

  if (body.role !== undefined && body.role !== user.role) {
    if (body.role === 'superadmin' || user.role === 'superadmin') {
      throw new HttpError(400, 'validation_failed', 'Superadmin accounts cannot be changed here.');
    }
    if (actor.role === 'admin' && !(ADMIN_MANAGEABLE as readonly string[]).includes(body.role)) {
      throw forbidden('An admin can give only controller or user roles.');
    }
    if (user.role === 'admin' && user.status === 'active') await assertNotLastActiveAdmin(user);
    user.role = body.role;
  }
  if (body.fullName !== undefined) user.fullName = encryptValue(body.fullName, settings.userDataKeys);
  if (body.phone !== undefined) {
    user.phone = body.phone === '' ? undefined : encryptValue(body.phone, settings.userDataKeys);
  }
  await user.save();

  await writeAudit({
    companyId: user.companyId ? String(user.companyId) : null,
    ownerId: String(user._id),
    actor: { type: 'user', id: actor.id, role: actor.role },
    action: 'user.update',
    target: { type: 'user', id: String(user._id) },
    details: { fields: Object.keys(body).join(',') },
  });
  return toUserDetail(user, settings);
}

// Deactivate, activate or delete. Ending a user's access also ends all of their sessions.
export async function setUserStatus(
  actor: AuthUser,
  id: string,
  companyId: string | undefined,
  status: 'active' | 'inactive' | 'deleted',
  settings: AuthSettings,
) {
  const user = await findUserForActor(actor, id, companyId);
  if (!user || (status === 'active' && user.status === 'deleted')) throw notFound();
  if (String(user._id) === actor.id) {
    throw new HttpError(409, 'self_action', 'You cannot change your own account this way.');
  }
  assertCanManage(actor, user);

  if (status !== 'active' && user.status === 'active') await assertNotLastActiveAdmin(user);

  user.status = status;
  await user.save();
  if (status !== 'active') await revokeAllSessions(String(user._id));

  const action =
    status === 'active' ? 'user.activate' : status === 'inactive' ? 'user.deactivate' : 'user.delete';
  await writeAudit({
    companyId: user.companyId ? String(user.companyId) : null,
    ownerId: String(user._id),
    actor: { type: 'user', id: actor.id, role: actor.role },
    action,
    target: { type: 'user', id: String(user._id) },
  });
  return toUserDetail(user, settings);
}

export async function resetPassword(
  actor: AuthUser,
  id: string,
  companyId: string | undefined,
  tempPassword: string,
) {
  const user = await findUserForActor(actor, id, companyId);
  if (!user || user.status === 'deleted') throw notFound();
  if (String(user._id) === actor.id) {
    throw new HttpError(409, 'self_action', 'Use change password for your own account.');
  }
  assertCanManage(actor, user);

  user.passwordHash = await hashPassword(tempPassword);
  user.mustChangePassword = true;
  await user.save();
  await revokeAllSessions(String(user._id));
  await writeAudit({
    companyId: user.companyId ? String(user.companyId) : null,
    ownerId: String(user._id),
    actor: { type: 'user', id: actor.id, role: actor.role },
    action: 'user.password_reset',
    target: { type: 'user', id: String(user._id) },
  });
}
