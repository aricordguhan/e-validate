// Per-company SAP DRC settings. The client ID and secret are encrypted at rest and never returned.
import { Company } from '../models/index.js';
import { decryptValue, encryptValue } from '../security/crypto.js';
import type { AuthUser } from '../security/scope.js';
import { HttpError } from '../utils/errors.js';
import { writeAudit } from './auditService.js';
import { createDrcConnector, DrcError, missingSettings } from '../drc/connector.js';
import type { DrcRuntime } from '../drc/runtime.js';
import { endpointFor, type LoadedCompany } from './drcEndpoint.js';
import type { AuthSettings } from './authService.js';
import { notFound, parseObjectId } from './permissions.js';

export interface DrcSettingsInput {
  baseUrl?: string;
  tokenUrl?: string;
  clientId?: string;
  clientSecret?: string;
  autoSubmit?: boolean;
}

// An admin reads its own company. A superadmin must name the company in ?companyId=.
function targetCompanyId(actor: AuthUser, companyId: string | undefined): string {
  if (actor.role === 'superadmin') {
    if (!companyId) throw new HttpError(400, 'validation_failed', 'Pick a company first (companyId).');
    return companyId;
  }
  if (!actor.companyId) throw notFound();
  return actor.companyId;
}

function maskClientId(clientId: string | null): string | null {
  if (!clientId) return null;
  return `****${clientId.slice(-4)}`;
}

async function loadCompany(actor: AuthUser, companyId: string | undefined) {
  const company = await Company.findById(parseObjectId(targetCompanyId(actor, companyId)))
    .select('+drc.clientSecret')
    .exec();
  if (!company) throw notFound();
  return company;
}

interface CompanyLike {
  trn: string;
  peppolParticipantId: string;
  drc?: {
    baseUrl?: string;
    tokenUrl?: string;
    autoSubmit?: boolean;
    clientId?: unknown;
    clientSecret?: unknown;
  } | null;
}

function drcView(
  company: {
    trn: string;
    peppolParticipantId: string;
    drc?: {
      baseUrl?: string;
      tokenUrl?: string;
      autoSubmit?: boolean;
      clientId?: unknown;
      clientSecret?: unknown;
    } | null;
  },
  settings: AuthSettings,
) {
  const clientId = company.drc?.clientId
    ? decryptValue(company.drc.clientId as Parameters<typeof decryptValue>[0], settings.userDataKeys)
    : null;
  return {
    baseUrl: company.drc?.baseUrl ?? null,
    tokenUrl: company.drc?.tokenUrl ?? null,
    clientIdMasked: maskClientId(clientId),
    hasSecret: Boolean(company.drc?.clientSecret),
    autoSubmit: company.drc?.autoSubmit ?? false,
    peppolParticipantId: company.peppolParticipantId,
    sellerTrn: company.trn,
  };
}

export async function getDrcSettings(actor: AuthUser, companyId: string | undefined, settings: AuthSettings) {
  const company = await loadCompany(actor, companyId);
  return drcView(company.toObject() as unknown as CompanyLike, settings);
}

export async function updateDrcSettings(
  actor: AuthUser,
  companyId: string | undefined,
  input: DrcSettingsInput,
  settings: AuthSettings,
) {
  const company = await loadCompany(actor, companyId);
  if (input.baseUrl !== undefined) company.set('drc.baseUrl', input.baseUrl);
  if (input.tokenUrl !== undefined) company.set('drc.tokenUrl', input.tokenUrl);
  if (input.autoSubmit !== undefined) company.set('drc.autoSubmit', input.autoSubmit);
  if (input.clientId !== undefined) {
    company.set('drc.clientId', encryptValue(input.clientId, settings.userDataKeys));
  }
  if (input.clientSecret !== undefined) {
    company.set('drc.clientSecret', encryptValue(input.clientSecret, settings.userDataKeys));
  }
  await company.save();

  await writeAudit({
    companyId: String(company._id),
    actor: { type: 'user', id: actor.id, role: actor.role },
    action: 'drc.settings_update',
    target: { type: 'company', id: String(company._id), label: company.name },
    // Field names only: never the values.
    details: { fields: Object.keys(input).join(',') },
  });
  return drcView(company.toObject() as unknown as CompanyLike, settings);
}

// Proves the company's SAP DRC login (a token request). Sends no document and stores nothing.
export async function testDrcConnection(
  actor: AuthUser,
  companyId: string | undefined,
  settings: AuthSettings,
  runtime: DrcRuntime,
) {
  const company = await loadCompany(actor, companyId);
  const endpoint = endpointFor(
    company.toObject() as unknown as LoadedCompany,
    runtime,
    settings.userDataKeys,
  );
  const missing = missingSettings(endpoint);
  if (missing.length) {
    throw new HttpError(400, 'drc_not_configured', `SAP DRC settings are missing: ${missing.join(', ')}.`);
  }
  try {
    const login = await createDrcConnector({ endpoint, fetchImpl: runtime.fetchImpl }).checkLogin();
    return { ok: true as const, expiresInSeconds: login.expiresInSeconds };
  } catch (err) {
    if (err instanceof DrcError) throw new HttpError(400, 'drc_login_failed', err.message);
    throw err;
  }
}
