// Cockpit list: the documents the actor may see, filtered and paged. No XML and no lines in the list.
import { DOC_TYPES, DOCUMENT_STATUSES } from '../shared/index.js';
import { Document } from '../models/index.js';
import { scopeFilter, type AuthUser } from '../security/scope.js';
import { escapeRegex, parsePage } from '../utils/pagination.js';
import { oneOf, optionalText } from '../utils/query.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const OBJECT_ID = /^[a-f0-9]{24}$/;

// The Cockpit filter for one actor and query. Shared by the list and the CSV export, so both see the same documents.
export function listFilter(
  actor: AuthUser,
  companyParam: string | undefined,
  query: Record<string, unknown>,
): Record<string, unknown> {
  const filter: Record<string, unknown> = { ...scopeFilter(actor, companyParam) };

  const status = oneOf(query.status, DOCUMENT_STATUSES);
  if (status) filter.status = status;
  const docType = oneOf(query.docType, DOC_TYPES);
  if (docType) filter.docType = docType;
  const source = oneOf(query.source, ['user', 'erp'] as const);
  if (source) filter.ownerType = source;
  const batchId = optionalText(query.batchId, 30);
  if (batchId && OBJECT_ID.test(batchId)) filter.batchId = batchId;
  const text = optionalText(query.q, 60);
  if (text) {
    // The text is escaped first, so it matches literally.
    // eslint-disable-next-line security/detect-non-literal-regexp
    const pattern = new RegExp(escapeRegex(text), 'i');
    filter.$or = [{ docNumber: pattern }, { 'buyer.name': pattern }, { 'seller.name': pattern }];
  }
  const from = optionalText(query.from, 10);
  const to = optionalText(query.to, 10);
  if (from && DATE.test(from)) filter.issueDate = { ...(filter.issueDate as object), $gte: new Date(from) };
  if (to && DATE.test(to))
    filter.issueDate = { ...(filter.issueDate as object), $lte: new Date(`${to}T23:59:59Z`) };
  return filter;
}

export async function listDocuments(
  actor: AuthUser,
  companyParam: string | undefined,
  query: Record<string, unknown>,
) {
  const page = parsePage(query);
  const filter = listFilter(actor, companyParam, query);

  const [rows, total] = await Promise.all([
    Document.find(filter)
      .select(
        'docNumber docType status country issueDate currency seller.name buyer.name buyer.trn totals.taxExclusive totals.vatTotal totals.payable ownerType sourceSystem createdAt updatedAt ftaVerdict validation submission.drcMessageId',
      )
      .sort({ createdAt: -1 })
      .skip(page.skip)
      .limit(page.pageSize)
      .lean(),
    Document.countDocuments(filter),
  ]);
  return {
    items: rows.map((doc) => ({
      id: String(doc._id),
      docNumber: doc.docNumber,
      docType: doc.docType,
      status: doc.status,
      issueDate: doc.issueDate.toISOString().slice(0, 10),
      currency: doc.currency,
      sellerName: doc.seller?.name ?? null,
      buyerName: doc.buyer?.name ?? null,
      buyerTrn: doc.buyer?.trn ?? null,
      country: doc.country,
      net: doc.totals?.taxExclusive ? String(doc.totals.taxExclusive) : null,
      tax: doc.totals?.vatTotal ? String(doc.totals.vatTotal) : null,
      // The reference SAP DRC gave when the document was sent (the old app's "Authority ref.").
      authorityRef: doc.submission?.drcMessageId ?? null,
      updatedAt: doc.updatedAt ? doc.updatedAt.toISOString() : null,
      payable: doc.totals?.payable ? String(doc.totals.payable) : null,
      ownerType: doc.ownerType,
      sourceSystem: doc.sourceSystem,
      createdAt: doc.createdAt ? doc.createdAt.toISOString() : null,
      ftaVerdict: doc.ftaVerdict ?? null,
      issueCount: (doc.validation ?? []).length,
    })),
    page: page.page,
    pageSize: page.pageSize,
    total,
  };
}
