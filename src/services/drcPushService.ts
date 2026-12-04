// SAP DRC pushes: every push is stored first (evidence), then mapped onto its document.
// Mapping: delivery receipt -> delivered; TDD receipt -> sent to FTA; buyer MLS -> buyer's result;
// FTA MLS (AP / AB / RE) -> verdict and lock; error -> rejected; CREATE/Invoice -> incoming invoice.
import { Company, Document, DrcPush, IncomingDocument } from '../models/index.js';
import { parsePushEnvelope, documentReferenceIds, type ParsedPush } from '../drc/push.js';
import { parseMls } from '../drc/mls.js';
import { ruleMessagesIn } from '../drc/soap.js';
import type { DrcRuntime } from '../drc/runtime.js';
import type { KeyRing } from '../security/crypto.js';
import { sha256Hex } from '../security/hashing.js';
import { mapUbl } from '../ingest/ubl.js';
import { InvoiceInputSchema, type InvoiceInput } from '../shared/index.js';
import { normalizeInvoice, type NormalizedInvoice } from '../ingest/normalize.js';
import { documentFields } from './ingestService.js';
import { writeAudit } from './auditService.js';
import type { AppLogger } from '../utils/logger.js';
import type { Types } from 'mongoose';
import { openPushBody, sealPushBody } from './drcPushBody.js';

export interface PushReply {
  status: 'SUCCESS' | 'FAILURE';
  code: string;
  description: string;
}

export interface PushContext {
  runtime: DrcRuntime;
  keys: KeyRing;
  logger: AppLogger;
  systemId: string;
  now?: () => Date;
}

const ACTOR = { type: 'drc' as const, id: 'sap-drc' };
const OK: PushReply = { status: 'SUCCESS', code: '', description: '' };
const READ_FAILED: PushReply = {
  status: 'FAILURE',
  code: 'ERROR',
  description: 'The message could not be read.',
};
const PROCESS_FAILED: PushReply = {
  status: 'FAILURE',
  code: 'ERROR',
  description: 'The message could not be processed.',
};
const NOT_ACCEPTING: PushReply = {
  status: 'FAILURE',
  code: 'ERROR',
  description: 'The company is not accepting DRC messages.',
};
const DUPLICATE_CODE = 11000;

export function isDuplicateKey(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === DUPLICATE_CODE;
}

interface Mapped {
  status: 'processed' | 'unmatched';
  documentId: Types.ObjectId | null;
  incomingDocumentId: Types.ObjectId | null;
}

// The company a push belongs to: the participant ID it was sent for (AltPartnerId, else the receiver).
async function companyFor(parsed: ParsedPush) {
  const participant = parsed.altPartnerId || parsed.receiverId;
  if (!participant) return null;
  return Company.findOne({ peppolParticipantId: participant })
    .select('_id name suspendedAt trn peppolParticipantId')
    .lean();
}

// A document in the company: by its DRC ticket first (receipts and MLS), then by its number.
async function documentFor(companyId: Types.ObjectId, parsed: ParsedPush) {
  const tickets = [parsed.documentName, ...documentReferenceIds(parsed.root)].filter(Boolean);
  for (const ticket of tickets) {
    const byTicket = await Document.findOne({ companyId, 'submission.drcMessageId': ticket });
    if (byTicket) return byTicket;
  }
  if (parsed.documentId) {
    return Document.findOne({ companyId, docNumber: parsed.documentId }).sort({ createdAt: -1 });
  }
  return null;
}

// Keeps the document's own issues and replaces the ones written by an earlier push (safe to re-run).
function withoutPushIssues(validation: { ruleId: string }[] | undefined) {
  return (validation ?? []).filter((issue) => !/^(FTA|DRC)-/.test(issue.ruleId));
}

async function audit(
  companyId: Types.ObjectId,
  doc: { _id: Types.ObjectId; docNumber: string; ownerId: Types.ObjectId } | null,
  pushId: string,
  details: Record<string, string>,
) {
  await writeAudit({
    companyId: String(companyId),
    ownerId: doc ? String(doc.ownerId) : undefined,
    actor: ACTOR,
    action: 'drc.push',
    target: doc
      ? { type: 'document', id: String(doc._id), label: doc.docNumber }
      : { type: 'company', id: String(companyId) },
    details: { pushId, ...details },
  });
}

async function applyToDocument(
  doc: NonNullable<Awaited<ReturnType<typeof documentFor>>>,
  parsed: ParsedPush,
  pushId: string,
  now: Date,
): Promise<void> {
  const base = { kind: parsed.kind, action: parsed.action, documentType: parsed.documentType };
  if (parsed.kind === 'delivery') {
    await Document.updateOne(
      { _id: doc._id },
      { $set: { 'delivery.status': 'delivered', 'delivery.at': now, 'delivery.pushId': pushId } },
    );
    await audit(doc.companyId, doc, pushId, { ...base, result: 'delivered to buyer access point' });
    return;
  }
  if (parsed.kind === 'tdd') {
    await Document.updateOne(
      { _id: doc._id },
      { $set: { 'tdd.status': 'sent', 'tdd.at': now, 'tdd.pushId': pushId } },
    );
    await audit(doc.companyId, doc, pushId, { ...base, result: 'tax data document sent to FTA' });
    return;
  }
  if (parsed.kind === 'error') {
    if (doc.ftaVerdict) {
      await audit(doc.companyId, doc, pushId, {
        ...base,
        result: 'error after the FTA verdict (recorded only)',
      });
      return;
    }
    const issues = (parsed.root ? ruleMessagesIn(parsed.root) : []).map((rule) => ({
      ruleId: `DRC-${rule.code}`.slice(0, 60),
      severity: 'error' as const,
      message: rule.message.slice(0, 500),
    }));
    const finalIssues = issues.length
      ? issues
      : [{ ruleId: 'DRC-ERROR', severity: 'error' as const, message: 'SAP DRC reported an error.' }];
    await Document.updateOne(
      { _id: doc._id },
      {
        $set: {
          status: 'REJECTED',
          validation: [...withoutPushIssues(doc.validation as { ruleId: string }[]), ...finalIssues],
        },
      },
    );
    await audit(doc.companyId, doc, pushId, {
      ...base,
      from: doc.status,
      to: 'REJECTED',
      result: 'rejected by SAP DRC',
    });
    return;
  }
  if (parsed.kind === 'mls') {
    if (!parsed.root) return;
    const mls = parseMls(parsed.root);
    const details = {
      ...base,
      responseCode: mls.responseCode,
      sender: parsed.sender ?? 'unknown',
      summary: (mls.summary ?? '').slice(0, 300),
    };
    if (parsed.sender === 'buyer') {
      const status =
        mls.responseCode === 'RE'
          ? 'failed'
          : mls.responseCode === 'AP' || mls.responseCode === 'AB'
            ? 'delivered'
            : null;
      if (status)
        await Document.updateOne(
          { _id: doc._id },
          { $set: { 'delivery.status': status, 'delivery.at': now, 'delivery.pushId': pushId } },
        );
      await audit(doc.companyId, doc, pushId, {
        ...details,
        result: `buyer access point: ${mls.responseCode}`,
      });
      return;
    }
    // FTA verdict: the first one stands. A later one is only recorded.
    if (doc.ftaVerdict || !['AP', 'AB', 'RE'].includes(mls.responseCode)) {
      await audit(doc.companyId, doc, pushId, {
        ...details,
        result: doc.ftaVerdict ? 'FTA verdict already recorded' : 'FTA message, no verdict',
      });
      return;
    }
    const issues = mls.rules.map((rule) => ({
      ruleId: `FTA-${rule.code ?? rule.reasonCode ?? 'MLS'}`.slice(0, 60),
      severity: 'error' as const,
      path: rule.path ? rule.path.slice(0, 200) : undefined,
      message: rule.text.slice(0, 500),
    }));
    const status =
      mls.responseCode === 'AP' ? 'ACCEPTED' : mls.responseCode === 'RE' ? 'REJECTED' : doc.status;
    await Document.updateOne(
      { _id: doc._id },
      {
        $set: {
          status,
          ftaVerdict: mls.responseCode,
          lockedAt: now,
          authorityResponse: {
            responseCode: mls.responseCode,
            issues: mls.rules.map((rule) => ({
              code: (rule.code ?? 'MLS').slice(0, 60),
              text: rule.text.slice(0, 1000),
              path: rule.path ? rule.path.slice(0, 200) : undefined,
            })),
            pushId,
            at: now,
          },
          validation: [
            ...withoutPushIssues(doc.validation as { ruleId: string }[]),
            ...(mls.responseCode === 'RE' ? issues : []),
          ],
        },
      },
    );
    await audit(doc.companyId, doc, pushId, {
      ...details,
      from: doc.status,
      to: status,
      result: `FTA verdict ${mls.responseCode}; document locked`,
    });
  }
}

// CREATE/Invoice: a supplier invoice addressed to the company. Stored as an incoming document, never submitted.
async function applyIncoming(
  companyId: Types.ObjectId,
  parsed: ParsedPush,
  pushId: string,
  now: Date,
): Promise<Types.ObjectId | null> {
  const mapped = mapUbl(parsed.content);
  // mapUbl returns { index, value } items; value is the invoice in the upload shape.
  const first = mapped.invoices[0]?.value;
  if (!first) throw new Error('The incoming invoice could not be read.');
  const input = InvoiceInputSchema.safeParse(first);
  if (!input.success) throw new Error('The incoming invoice is not valid.');
  const { invoice } = normalizeInvoice(input.data as InvoiceInput);
  if (!invoice) throw new Error('The incoming invoice is not valid.');
  const fields = documentFields(invoice as NormalizedInvoice, companyId, invoice.seller.trn ?? '');
  try {
    const created = await IncomingDocument.create({
      companyId,
      drcPushId: pushId,
      uuid: fields.uuid,
      docType: fields.docType,
      docNumber: fields.docNumber,
      issueDate: fields.issueDate,
      currency: fields.currency,
      seller: fields.seller,
      buyer: fields.buyer,
      totals: fields.totals,
      payloadXml: parsed.content,
      receivedAt: now,
    });
    await audit(companyId, null, pushId, { kind: 'incomingInvoice', result: 'incoming invoice stored' });
    return created._id;
  } catch (err) {
    if (isDuplicateKey(err)) return null; // already received
    throw err;
  }
}

// Maps one stored push onto the company's data. Never called for a duplicate.
export async function applyPush(
  pushId: string,
  parsed: ParsedPush,
  companyId: Types.ObjectId | null,
  ctx: PushContext,
): Promise<Mapped> {
  const now = ctx.now ? ctx.now() : new Date();
  if (!companyId) return { status: 'unmatched', documentId: null, incomingDocumentId: null };
  if (parsed.kind === 'incomingInvoice') {
    const incoming = await applyIncoming(companyId, parsed, pushId, now);
    return { status: 'processed', documentId: null, incomingDocumentId: incoming };
  }
  if (parsed.kind === 'unknown') {
    await audit(companyId, null, pushId, {
      kind: 'unknown',
      action: parsed.action,
      documentType: parsed.documentType,
    });
    return { status: 'processed', documentId: null, incomingDocumentId: null };
  }
  const doc = await documentFor(companyId, parsed);
  if (!doc) return { status: 'unmatched', documentId: null, incomingDocumentId: null };
  await applyToDocument(doc, parsed, pushId, now);
  return { status: 'processed', documentId: doc._id, incomingDocumentId: null };
}

// Receives one push: checks it is new, stores it, maps it, and returns the exact reply for SAP.
// Callers check the token and systemid before this (nothing is stored for a refused push).
export async function receivePush(
  raw: string,
  ctx: PushContext,
): Promise<{ reply: PushReply; duplicate: boolean; pushId: string | null }> {
  const sha256 = sha256Hex(raw);
  if (await DrcPush.exists({ sha256 })) return { reply: OK, duplicate: true, pushId: null };
  const sealed = sealPushBody(raw, ctx.keys);

  let parsed: ParsedPush;
  try {
    parsed = parsePushEnvelope(raw);
  } catch {
    // Kept as evidence, so an operator can see what SAP sent.
    try {
      const stored = await DrcPush.create({
        sha256,
        rawBodyEnc: sealed.enc,
        bodyBytes: sealed.bytes,
        systemId: ctx.systemId || null,
        kind: 'unknown',
        processing: { status: 'failed', error: 'The message could not be read.' },
        receivedAt: ctx.now ? ctx.now() : new Date(),
      });
      return { reply: READ_FAILED, duplicate: false, pushId: String(stored._id) };
    } catch (err) {
      if (isDuplicateKey(err)) return { reply: OK, duplicate: true, pushId: null };
      throw err;
    }
  }

  const company = await companyFor(parsed);
  const companyId = company?._id ?? null;
  let pushDoc;
  try {
    pushDoc = await DrcPush.create({
      companyId,
      ownerId: null,
      sha256,
      rawBodyEnc: sealed.enc,
      bodyBytes: sealed.bytes,
      systemId: ctx.systemId || null,
      action: parsed.action.slice(0, 60) || null,
      documentType: parsed.documentType.slice(0, 60) || null,
      kind: parsed.kind,
      sender: parsed.sender,
      participantId: (parsed.altPartnerId || parsed.receiverId).slice(0, 60) || null,
      processing: { status: 'processed' },
      receivedAt: ctx.now ? ctx.now() : new Date(),
    });
  } catch (err) {
    if (isDuplicateKey(err)) return { reply: OK, duplicate: true, pushId: null };
    throw err;
  }
  const pushId = String(pushDoc._id);

  if (company?.suspendedAt) {
    await DrcPush.updateOne(
      { _id: pushDoc._id },
      { $set: { 'processing.status': 'failed', 'processing.error': 'Company is suspended.' } },
    );
    return { reply: NOT_ACCEPTING, duplicate: false, pushId };
  }

  try {
    const mapped = await applyPush(pushId, parsed, companyId, ctx);
    await DrcPush.updateOne(
      { _id: pushDoc._id },
      {
        $set: {
          'processing.status': mapped.status === 'unmatched' ? 'unmatched' : 'processed',
          'processing.error': null,
          documentId: mapped.documentId,
          incomingDocumentId: mapped.incomingDocumentId,
        },
      },
    );
    return { reply: OK, duplicate: false, pushId };
  } catch (err) {
    ctx.logger.error(
      { pushId, kind: parsed.kind, reason: err instanceof Error ? err.name : 'error' },
      'drc push not processed',
    );
    await DrcPush.updateOne(
      { _id: pushDoc._id },
      {
        $set: { 'processing.status': 'failed', 'processing.error': 'Processing failed; see the server log.' },
      },
    );
    return { reply: PROCESS_FAILED, duplicate: false, pushId };
  }
}

// Re-runs the mapping for a stored push (superadmin, after a fix). The stored body is the source.
export async function reprocessPush(pushId: string, ctx: PushContext): Promise<{ status: string }> {
  const push = await DrcPush.findById(pushId).select('+rawBodyEnc');
  if (!push) throw new Error('push not found');
  const parsed = parsePushEnvelope(openPushBody(push.rawBodyEnc, ctx.keys));
  const company = push.companyId
    ? await Company.findById(push.companyId).select('_id').lean()
    : await companyFor(parsed);
  const companyId = company?._id ?? null;
  try {
    const mapped = await applyPush(pushId, parsed, companyId, ctx);
    await DrcPush.updateOne(
      { _id: push._id },
      {
        $set: {
          companyId,
          kind: parsed.kind,
          sender: parsed.sender,
          'processing.status': mapped.status === 'unmatched' ? 'unmatched' : 'processed',
          'processing.error': null,
          documentId: mapped.documentId,
          incomingDocumentId: mapped.incomingDocumentId,
        },
      },
    );
    return { status: mapped.status };
  } catch (err) {
    await DrcPush.updateOne(
      { _id: push._id },
      {
        $set: { 'processing.status': 'failed', 'processing.error': 'Processing failed; see the server log.' },
      },
    );
    throw err;
  }
}

export function replyXml(reply: PushReply): string {
  const esc = (value: string) =>
    value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  return (
    '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>' +
    '<n0:DcpPushServiceResponse xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style">' +
    '<ExternalResponse></ExternalResponse>' +
    `<Message><Code>${esc(reply.code)}</Code><Description>${esc(reply.description)}</Description></Message>` +
    `<Status>${esc(reply.status)}</Status>` +
    '</n0:DcpPushServiceResponse></soap:Body></soap:Envelope>'
  );
}
