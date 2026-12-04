// The SAP DRC endpoint for one company: its own settings first, then the environment values (demo and local use).
import type { Types } from 'mongoose';
import { Company } from '../models/index.js';
import { decryptValue, type KeyRing } from '../security/crypto.js';
import type { DrcRuntime } from '../drc/runtime.js';
import type { EndpointSettings } from '../drc/connector.js';
import { HttpError } from '../utils/errors.js';

export interface LoadedCompany {
  _id: Types.ObjectId;
  name: string;
  trn: string;
  peppolParticipantId: string;
  suspendedAt?: Date | null;
  drc?: {
    baseUrl?: string | null;
    tokenUrl?: string | null;
    clientId?: unknown;
    clientSecret?: unknown;
  } | null;
}

export async function loadCompanyForDrc(companyId: Types.ObjectId): Promise<LoadedCompany | null> {
  return (await Company.findById(companyId).select('+drc.clientSecret').lean()) as LoadedCompany | null;
}

// Company values win; an empty field falls back to the environment value of the same meaning.
export function endpointFor(company: LoadedCompany, runtime: DrcRuntime, keys: KeyRing): EndpointSettings {
  const clientId = company.drc?.clientId
    ? decryptValue(company.drc.clientId as Parameters<typeof decryptValue>[0], keys)
    : undefined;
  const clientSecret = company.drc?.clientSecret
    ? decryptValue(company.drc.clientSecret as Parameters<typeof decryptValue>[0], keys)
    : undefined;
  return {
    baseUrl: company.drc?.baseUrl || runtime.fallback.baseUrl,
    tokenUrl: company.drc?.tokenUrl || runtime.fallback.tokenUrl,
    clientId: clientId || runtime.fallback.clientId,
    clientSecret: clientSecret || runtime.fallback.clientSecret,
    submitPath: runtime.submitPath,
  };
}

export function assertNotSuspended(company: LoadedCompany): void {
  if (company.suspendedAt) {
    throw new HttpError(403, 'company_suspended', 'This company is suspended. DRC is not available.');
  }
}
