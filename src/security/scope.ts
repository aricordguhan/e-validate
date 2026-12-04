// Data scoping. Every find, count, update, delete and aggregate merges scopeFilter(user) into its query.
// Copied from AGENTS.md; the superadmin company switch is the only optional input.
import type { Role } from '../shared/index.js';
import { Types } from 'mongoose';
import type { QueryFilter, Model, PipelineStage } from 'mongoose';

export interface AuthUser {
  id: string;
  role: Role;
  companyId: string | null;
}

export function scopeFilter(user: AuthUser, companyId?: string): Record<string, unknown> {
  switch (user.role) {
    case 'superadmin':
      return companyId ? { companyId } : {};
    case 'admin':
    case 'controller':
      return { companyId: user.companyId };
    case 'user':
      return { companyId: user.companyId, ownerId: user.id };
  }
}

// Wraps a model so that the scope cannot be left out. The scope is combined with $and, so a caller's
// filter can narrow the result but can never widen it.
export function scopedRepo<T>(model: Model<T>, user: AuthUser, companyId?: string) {
  const scope = (): QueryFilter<T> => scopeFilter(user, companyId) as QueryFilter<T>;
  const merge = (filter: QueryFilter<T> = {}): QueryFilter<T> =>
    ({ $and: [filter, scope()] }) as QueryFilter<T>;

  return {
    find: (filter?: QueryFilter<T>) => model.find(merge(filter)),
    findOne: (filter?: QueryFilter<T>) => model.findOne(merge(filter)),
    countDocuments: (filter?: QueryFilter<T>) => model.countDocuments(merge(filter)),
    updateOne: (filter: QueryFilter<T>, update: Parameters<Model<T>['updateOne']>[1]) =>
      model.updateOne(merge(filter), update),
    updateMany: (filter: QueryFilter<T>, update: Parameters<Model<T>['updateMany']>[1]) =>
      model.updateMany(merge(filter), update),
    deleteOne: (filter: QueryFilter<T>) => model.deleteOne(merge(filter)),
    deleteMany: (filter: QueryFilter<T>) => model.deleteMany(merge(filter)),
    // $match with the scope is always the first stage.
    aggregate: (pipeline: PipelineStage[] = []) =>
      model.aggregate([{ $match: castIds(scope()) }, ...pipeline]),
  };
}

// Aggregation pipelines do not cast values to ObjectId (find and count do), so the scope IDs are cast here.
export function castIds(filter: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(filter).map(([key, value]) => [
      key,
      typeof value === 'string' && Types.ObjectId.isValid(value) ? new Types.ObjectId(value) : value,
    ]),
  );
}
