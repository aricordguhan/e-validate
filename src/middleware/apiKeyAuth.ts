import type { NextFunction, Request, Response } from 'express';
import { Company, ErpSystem } from '../models/index.js';
import { apiKeyHash } from '../security/hashing.js';
import { HttpError } from '../utils/errors.js';
import { asyncRoute } from '../utils/asyncRoute.js';

export interface ErpActor {
  id: string;
  name: string;
  companyId: string;
}

declare module 'express-serve-static-core' {
  interface Request {
    erp?: ErpActor;
  }
}

// ERP systems authenticate with X-API-Key. The key is hashed with API_KEY_PEPPER and looked up by hash;
// the plain key is never stored. A revoked key, or a key of a suspended company, answers 401 (nothing else leaks).
export function apiKeyAuth(apiKeyPepper: string) {
  return asyncRoute(async (req: Request, _res: Response, next: NextFunction) => {
    const header = req.headers['x-api-key'];
    const invalid = new HttpError(
      401,
      'api_key_invalid',
      'The API key is missing, wrong, revoked or disabled.',
    );
    if (typeof header !== 'string' || header.length < 20 || header.length > 200) throw invalid;

    const system = await ErpSystem.findOne({ keyHash: apiKeyHash(header, apiKeyPepper) }).lean();
    if (!system || system.status !== 'active') throw invalid;

    const company = await Company.findById(system.companyId).select('status').lean();
    if (!company || company.status !== 'active') throw invalid;

    await ErpSystem.updateOne({ _id: system._id }, { $set: { lastUsedAt: new Date() } });
    req.erp = { id: String(system._id), name: system.name, companyId: String(system.companyId) };
    next();
  });
}
