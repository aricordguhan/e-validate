// Cockpit export: the documents the actor may see, with the Cockpit filters, as CSV.
// A cell that starts with = + - @ (or a tab or line break) is written with a leading apostrophe, so a spreadsheet
// does not run it as a formula (AGENTS.md: CSV/Excel export escapes formula cells).
import { Document } from '../models/index.js';
import type { AuthUser } from '../security/scope.js';
import { listFilter } from './documentListService.js';

export const EXPORT_LIMIT = 5000;
const HEADER = [
  'Number',
  'Type',
  'Status',
  'Issue date',
  'Currency',
  'Buyer',
  'Payable',
  'Source',
  'FTA verdict',
  'Issues',
];

export function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export async function exportDocumentsCsv(
  actor: AuthUser,
  companyParam: string | undefined,
  query: Record<string, unknown>,
): Promise<string> {
  const rows = await Document.find(listFilter(actor, companyParam, query))
    .select(
      'docNumber docType status issueDate currency buyer.name totals.payable ownerType sourceSystem ftaVerdict validation',
    )
    .sort({ createdAt: -1 })
    .limit(EXPORT_LIMIT)
    .lean();
  const lines = rows.map((doc) =>
    [
      doc.docNumber,
      doc.docType,
      doc.status,
      doc.issueDate ? doc.issueDate.toISOString().slice(0, 10) : '',
      doc.currency,
      doc.buyer?.name ?? '',
      doc.totals?.payable ? String(doc.totals.payable) : '',
      doc.sourceSystem,
      doc.ftaVerdict ?? '',
      (doc.validation ?? []).length,
    ]
      .map(csvCell)
      .join(','),
  );
  return [HEADER.join(','), ...lines].join('\r\n') + '\r\n';
}
