// Companies (superadmin) and the company summary for everyone else.
import { Types } from 'mongoose';
import type { CompanyCreateBody, CompanyUpdateSchema } from '../shared/index.js';
import type { z } from 'zod';
import { withTransaction } from '../db.js';
import { Batch, Company, Document, DrcPush, ErpSystem, RefreshToken, User } from '../models/index.js';
import { encryptValue } from '../security/crypto.js';
import { emailHash, hashPassword } from '../security/hashing.js';
import type { AuthUser } from '../security/scope.js';
import { escapeRegex, type Page } from '../utils/pagination.js';
import { HttpError } from '../utils/errors.js';
import { writeAudit } from './auditService.js';
import { notFound, parseObjectId } from './permissions.js';
import type { AuthSettings } from './authService.js';
import { toPublicUser, type UserRecord } from './userService.js';

type CompanyUpdate = z.infer<typeof CompanyUpdateSchema>;

export function companyDto(company: {
  _id: Types.ObjectId;
  name: string;
  trn: string;
  country: string;
  status: string;
  peppolParticipantId: string;
  suspendedAt?: Date | null;
  createdAt?: Date;
}) {
  return {
    id: String(company._id),
    name: company.name,
    trn: company.trn,
    country: company.country,
    status: company.status,
    peppolParticipantId: company.peppolParticipantId,
    suspendedAt: company.suspendedAt ? company.suspendedAt.toISOString() : null,
    createdAt: company.createdAt ? company.createdAt.toISOString() : null,
  };
}

export async function listCompanies(filter: { status?: string; q?: string }, page: Page) {
  const query: Record<string, unknown> = {};
  if (filter.status) query.status = filter.status;
  if (filter.q) {
    const pattern = { $regex: escapeRegex(filter.q), $options: 'i' };
    query.$or = [{ name: pattern }, { trn: pattern }];
  }
  const [companies, total] = await Promise.all([
    Company.find(query).sort({ name: 1 }).skip(page.skip).limit(page.pageSize).lean(),
    Company.countDocuments(query),
  ]);
  const items = await Promise.all(
    companies.map(async (company) => ({
      ...companyDto(company),
      userCount: await User.countDocuments({ companyId: company._id }),
      documentCount: await Document.countDocuments({ companyId: company._id }),
    })),
  );
  return { items, page: page.page, pageSize: page.pageSize, total };
}

export async function getCompany(id: string) {
  const company = await Company.findById(parseObjectId(id)).lean();
  if (!company) throw notFound();
  return companyDto(company);
}

// Creates the company and its first admin in one transaction. The admin's companyId is fixed to the new company.
export async function createCompanyWithAdmin(
  actor: AuthUser,
  body: CompanyCreateBody,
  settings: AuthSettings,
) {
  const actorId = new Types.ObjectId(actor.id);
  const passwordHash = await hashPassword(body.admin.tempPassword);

  const created = await withTransaction(async (session) => {
    const [company] = await Company.create(
      [
        {
          name: body.company.name,
          trn: body.company.trn,
          country: body.company.country,
          status: 'active',
          peppolParticipantId: body.company.peppolParticipantId,
          createdBy: actorId,
        },
      ],
      { session },
    );
    if (!company) throw new Error('company was not created');

    const [admin] = await User.create(
      [
        {
          role: 'admin',
          companyId: company._id,
          emailHash: emailHash(body.admin.email, settings.emailHashPepper),
          email: encryptValue(body.admin.email.trim().toLowerCase(), settings.userDataKeys),
          fullName: encryptValue(body.admin.fullName, settings.userDataKeys),
          phone: body.admin.phone ? encryptValue(body.admin.phone, settings.userDataKeys) : undefined,
          passwordHash,
          status: 'active',
          mustChangePassword: true,
          createdBy: actorId,
        },
      ],
      { session },
    );
    if (!admin) throw new Error('admin was not created');

    const who = { type: 'user' as const, id: actor.id, role: actor.role };
    await writeAudit(
      {
        companyId: String(company._id),
        actor: who,
        action: 'company.create',
        target: { type: 'company', id: String(company._id), label: company.name },
      },
      session,
    );
    await writeAudit(
      {
        companyId: String(company._id),
        ownerId: String(admin._id),
        actor: who,
        action: 'user.create',
        target: { type: 'user', id: String(admin._id) },
        details: { role: 'admin' },
      },
      session,
    );
    return { company, admin };
  });

  return {
    company: companyDto(created.company),
    admin: toPublicUser(created.admin.toObject() as unknown as UserRecord, settings.userDataKeys),
  };
}

export async function updateCompany(actor: AuthUser, id: string, body: CompanyUpdate) {
  const company = await Company.findById(parseObjectId(id));
  if (!company) throw notFound();
  if (body.name !== undefined) company.name = body.name;
  if (body.peppolParticipantId !== undefined) company.peppolParticipantId = body.peppolParticipantId;
  await company.save();
  await writeAudit({
    companyId: String(company._id),
    actor: { type: 'user', id: actor.id, role: actor.role },
    action: 'company.update',
    target: { type: 'company', id: String(company._id), label: company.name },
    details: { fields: Object.keys(body).join(',') },
  });
  return companyDto(company);
}

// Suspending ends every session of the company and blocks its users, its API keys and its DRC push.
export async function suspendCompany(actor: AuthUser, id: string, reason: string) {
  const companyId = parseObjectId(id);
  const company = await Company.findById(companyId);
  if (!company) throw notFound();
  if (company.status === 'suspended') return companyDto(company);

  await withTransaction(async (session) => {
    company.status = 'suspended';
    company.suspendedAt = new Date();
    company.suspendedBy = new Types.ObjectId(actor.id);
    await company.save({ session });
    await User.updateMany({ companyId }, { $inc: { tokenVersion: 1 } }, { session });
    await RefreshToken.updateMany(
      { companyId, revokedAt: null },
      { $set: { revokedAt: new Date() } },
      { session },
    );
    await writeAudit(
      {
        companyId: String(companyId),
        actor: { type: 'user', id: actor.id, role: actor.role },
        action: 'company.suspend',
        target: { type: 'company', id: String(companyId), label: company.name },
        details: { reason: reason.slice(0, 300) },
      },
      session,
    );
  });
  return companyDto(company);
}

export async function reactivateCompany(actor: AuthUser, id: string) {
  const company = await Company.findById(parseObjectId(id));
  if (!company) throw notFound();
  company.status = 'active';
  company.suspendedAt = undefined;
  company.suspendedBy = undefined;
  await company.save();
  await writeAudit({
    companyId: String(company._id),
    actor: { type: 'user', id: actor.id, role: actor.role },
    action: 'company.update',
    target: { type: 'company', id: String(company._id), label: company.name },
    details: { status: 'active' },
  });
  return companyDto(company);
}

// The company summary for admins, controllers and users (their own company only).
export async function currentCompany(companyId: Types.ObjectId) {
  const company = await Company.findById(companyId).lean();
  if (!company) throw notFound();
  return { id: String(company._id), name: company.name, trn: company.trn, status: company.status };
}

// Delete an empty company. Companies with any data must be suspended instead.
export async function deleteCompany(actor: AuthUser, id: string) {
  const company = await Company.findById(parseObjectId(id)).exec();
  if (!company) throw notFound();
  const companyId = company._id;
  const [users, documents, batches, erpSystems, drcPushes] = await Promise.all([
    User.exists({ companyId }),
    Document.exists({ companyId }),
    Batch.exists({ companyId }),
    ErpSystem.exists({ companyId }),
    DrcPush.exists({ companyId }),
  ]);
  if (users || documents || batches || erpSystems || drcPushes) {
    throw new HttpError(
      409,
      'company_not_empty',
      'This company still has data and cannot be deleted. Suspend it instead.',
    );
  }
  await company.deleteOne();
  await writeAudit({
    companyId: String(companyId),
    actor: { type: 'user', id: actor.id, role: actor.role },
    action: 'company.delete',
    target: { type: 'company', id: String(companyId), label: company.name },
    details: { name: company.name, trn: company.trn },
  });
  return { id: String(companyId), deleted: true };
}
