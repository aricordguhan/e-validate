// Who may touch what. Every route calls these helpers; the UI hiding a button is never the check.
import { Types } from 'mongoose';
import type { AuthUser } from '../security/scope.js';
import { HttpError } from '../utils/errors.js';

export const notFound = (): HttpError => new HttpError(404, 'not_found', 'Not found.');
export const forbidden = (message = 'Your role cannot do this.'): HttpError =>
  new HttpError(403, 'forbidden', message);

// A malformed id is "not found", the same answer as an id that does not exist.
export function parseObjectId(value: string): Types.ObjectId {
  if (!/^[a-f0-9]{24}$/i.test(value)) throw notFound();
  return new Types.ObjectId(value);
}

// ?companyId= is read only for a superadmin. For everyone else it is ignored (the company comes from the token).
export function companyParam(actor: AuthUser, query: Record<string, unknown>): string | undefined {
  if (actor.role !== 'superadmin') return undefined;
  const value = query.companyId;
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string')
    throw new HttpError(400, 'validation_failed', 'companyId must be a single id.');
  parseObjectId(value);
  return value;
}

// The company a new record belongs to. An admin's company is always its own; a superadmin must pick one.
export function companyForCreate(actor: AuthUser, picked?: string): Types.ObjectId {
  if (actor.role === 'superadmin') {
    if (!picked) throw new HttpError(400, 'validation_failed', 'Pick a company first (companyId).');
    return parseObjectId(picked);
  }
  if (!actor.companyId) throw forbidden();
  return parseObjectId(actor.companyId);
}

export function requireCompanyId(actor: AuthUser): Types.ObjectId {
  if (!actor.companyId) throw forbidden();
  return parseObjectId(actor.companyId);
}
