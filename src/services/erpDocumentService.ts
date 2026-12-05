// ERP API intake: invoices pushed by a source system with X-API-Key. Owner = the ERP system, not a user.
import { Types } from 'mongoose';
import { MAX_ERP_INVOICES } from '../shared/index.js';
import { withTransaction } from '../db.js';
import { Document, ErpSystem } from '../models/index.js';
import { parseJsonInvoices, type RawItem } from '../ingest/json.js';
import { mapUbl } from '../ingest/ubl.js';
import type { IngestIssue } from '../ingest/types.js';
import type { DocIssue } from './ingestService.js';
import type { ErpActor } from '../middleware/apiKeyAuth.js';
import { HttpError } from '../utils/errors.js';
import { classify, participantOf, prepare, storeCandidates, type Candidate } from './ingestService.js';

export interface ErpResult {
  docNumber: string;
  id: string | null;
  uuid: string | null;
  status: string;
  validation: DocIssue[];
}

// Body as sent by the ERP: JSON (one invoice, an array, or {documents}) or UBL XML.
export function parseErpBody(contentType: string, text: string): { items: RawItem[]; errors: IngestIssue[] } {
  if (contentType.includes('xml')) {
    const mapped = mapUbl(text);
    return {
      items: mapped.invoices.map((item) => ({ row: item.index, value: item.value })),
      errors: mapped.errors,
    };
  }
  return parseJsonInvoices(text);
}

export async function intake(actor: ErpActor, items: RawItem[]): Promise<{ results: ErpResult[] }> {
  if (items.length === 0) throw new HttpError(400, 'validation_failed', 'The request holds no invoice.');
  if (items.length > MAX_ERP_INVOICES) {
    throw new HttpError(400, 'validation_failed', `A request may hold at most ${MAX_ERP_INVOICES} invoices.`);
  }

  const companyId = new Types.ObjectId(actor.companyId);
  const erpId = new Types.ObjectId(actor.id);
  // Auto-submit (set per ERP system): documents that pass every rule are queued for SAP DRC at once.
  const system = await ErpSystem.findById(erpId).select('autoSubmit').lean();
  const submitValid = system?.autoSubmit === true;
  const candidates: Candidate[] = prepare(items, await participantOf(companyId));
  // ERP re-sends replace the document only if this same ERP system created it and it is not yet submitted.
  await classify(candidates, { companyId, actor: { role: 'erp', id: actor.id }, duplicates: 'replace' });

  const stored = await withTransaction((session) =>
    storeCandidates(candidates, {
      companyId,
      actor: { type: 'erp', id: actor.id, role: 'erp' },
      ownerId: erpId,
      ownerType: 'erp',
      sourceSystem: `erp:${actor.name}`,
      batchId: null,
      submitValid,
      session,
    }),
  );

  const results = stored.results.map((result) => {
    const candidate = candidates[result.index - 1];
    return {
      docNumber: candidate?.docNumber ?? '',
      id: result.id,
      uuid: result.uuid,
      status: result.status,
      validation: result.validation,
    };
  });
  return { results };
}

// Poll: the status of one document of this ERP system (by its UUID). Only the owning system sees it.
export async function statusByUuid(actor: ErpActor, uuid: string) {
  const doc = await Document.findOne({
    companyId: new Types.ObjectId(actor.companyId),
    ownerId: new Types.ObjectId(actor.id),
    ownerType: 'erp',
    uuid,
  })
    .select('uuid status delivery tdd ftaVerdict validation')
    .lean();
  if (!doc) throw new HttpError(404, 'not_found', 'Not found.');
  return {
    uuid: doc.uuid,
    status: doc.status,
    delivery: doc.delivery?.status ?? 'pending',
    tdd: doc.tdd?.status ?? 'pending',
    ftaVerdict: doc.ftaVerdict ?? null,
    issues: doc.validation ?? [],
  };
}
