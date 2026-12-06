// Dashboard numbers. Every aggregation starts from the caller's scope (castIds: the ids are real ObjectIds).
import { Company, Document } from '../models/index.js';
import { castIds, scopeFilter, type AuthUser } from '../security/scope.js';

export type Period = 'day' | 'week' | 'month';
// The MongoDB date format for each period (the bucket key in the chart).
function dateFormat(period: Period): string {
  switch (period) {
    case 'day':
      return '%Y-%m-%d';
    case 'week':
      return '%G-W%V';
    case 'month':
      return '%Y-%m';
  }
}

export async function dashboardStats(actor: AuthUser, companyParam: string | undefined, period: Period) {
  const match = castIds(scopeFilter(actor, companyParam));
  const [byStatus, bySource, byCountry, totals, byPeriod, byCompany] = await Promise.all([
    Document.aggregate([{ $match: match }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
    Document.aggregate([
      { $match: match },
      { $group: { _id: '$sourceSystem', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 10 },
    ]),
    Document.aggregate([
      { $match: match },
      {
        $group: {
          _id: '$country',
          count: { $sum: 1 },
          taxTotal: { $sum: { $toDouble: '$totals.vatTotal' } },
        },
      },
      { $sort: { count: -1 } },
      { $limit: 50 },
    ]),
    Document.aggregate([
      { $match: match },
      {
        $group: { _id: null, documents: { $sum: 1 }, vatTotal: { $sum: { $toDouble: '$totals.vatTotal' } } },
      },
    ]),
    Document.aggregate([
      { $match: match },
      {
        $group: {
          _id: { $dateToString: { format: dateFormat(period), date: '$createdAt' } },
          created: { $sum: 1 },
          accepted: { $sum: { $cond: [{ $eq: ['$status', 'ACCEPTED'] }, 1, 0] } },
          rejected: { $sum: { $cond: [{ $eq: ['$status', 'REJECTED'] }, 1, 0] } },
        },
      },
      { $sort: { _id: -1 } },
      { $limit: 60 },
    ]),
    // Super admins without a picked company see every company; the names come from the companies.
    actor.role === 'superadmin' && !companyParam
      ? Document.aggregate([
          { $group: { _id: '$companyId', count: { $sum: 1 } } },
          { $sort: { count: -1 } },
          { $limit: 50 },
        ])
      : Promise.resolve(null),
  ]);

  const count = (status: string) => byStatus.find((row) => row._id === status)?.count ?? 0;
  const accepted = count('ACCEPTED');
  const rejected = count('REJECTED');
  const names = byCompany
    ? await Company.find({ _id: { $in: byCompany.map((row) => row._id) } })
        .select('name')
        .lean()
    : [];

  return {
    byStatus: byStatus.map((row) => ({ status: row._id as string, count: row.count as number })),
    bySource: bySource.map((row) => ({
      source: (row._id as string) ?? 'unknown',
      count: row.count as number,
    })),
    byCountry: byCountry.map((row) => ({
      country: (row._id as string) ?? 'unknown',
      count: row.count as number,
      taxTotal: Number(((row.taxTotal as number | undefined) ?? 0).toFixed(2)),
    })),
    byPeriod: byPeriod.reverse().map((row) => ({
      period: row._id as string,
      created: row.created as number,
      accepted: row.accepted as number,
      rejected: row.rejected as number,
    })),
    byCompany:
      byCompany?.map((row) => ({
        companyId: String(row._id),
        name: names.find((company) => String(company._id) === String(row._id))?.name ?? null,
        count: row.count as number,
      })) ?? null,
    totals: {
      documents: (totals[0]?.documents as number | undefined) ?? 0,
      vatTotal: Number(((totals[0]?.vatTotal as number | undefined) ?? 0).toFixed(2)),
      acceptedRate: accepted + rejected > 0 ? Number((accepted / (accepted + rejected)).toFixed(4)) : null,
    },
    needsAttention: {
      validationFailed: count('VALIDATION_FAILED'),
      error: count('ERROR'),
      rejected,
    },
  };
}
