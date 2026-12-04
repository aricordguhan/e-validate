// Background worker: sends QUEUED documents to SAP DRC.
// - Claim: one document at a time, atomically, with a lease (lockedUntil), so two workers never send the same one.
// - Retryable failures (network, timeout, 429, 5xx) go back to QUEUED with exponential back-off; after MAX_ATTEMPTS they become ERROR.
// - A refusal by DRC (a fault) or a 4xx, a missing setting or a suspended company becomes ERROR at once.
// - Success: the XML that was sent is stored with the document, status SUBMITTED, and the SBDH instance ID as the ticket.
import { randomBytes } from 'node:crypto';
import { Document } from '../models/index.js';
import { buildPintAeXml, type PintInvoice } from '../drc/pintAe.js';
import { createDrcConnector, DrcError, DrcRejection, missingSettings } from '../drc/connector.js';
import type { DrcRuntime } from '../drc/runtime.js';
import type { KeyRing } from '../security/crypto.js';
import { assertNotSuspended, endpointFor, loadCompanyForDrc } from '../services/drcEndpoint.js';
import { writeAudit } from '../services/auditService.js';
import type { AppLogger } from '../utils/logger.js';

export const MAX_ATTEMPTS = 5;
export const LEASE_MS = 120_000;
const BASE_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 5 * 60_000;

export interface WorkerDeps {
  runtime: DrcRuntime;
  keys: KeyRing;
  logger: AppLogger;
  now?: () => Date;
  timeoutMs?: number;
}

export function backoffMs(attempt: number): number {
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, attempt - 1));
}

// Takes the next due QUEUED document and leases it. Returns null when nothing is due.
export async function claimNext(now: Date) {
  return Document.findOneAndUpdate(
    {
      status: 'QUEUED',
      'submission.nextAttemptAt': { $not: { $gt: now } },
      'submission.lockedUntil': { $not: { $gt: now } },
    },
    { $set: { 'submission.lockedUntil': new Date(now.getTime() + LEASE_MS) } },
    { returnDocument: 'after', sort: { 'submission.nextAttemptAt': 1 } },
  ).lean();
}

type Claimed = NonNullable<Awaited<ReturnType<typeof claimNext>>>;

function sendInstanceId(): string {
  return randomBytes(16).toString('hex').toUpperCase();
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : 'Unknown error';
}

// One send. Never throws: the outcome is written to the document.
export async function sendOne(
  doc: Claimed,
  deps: WorkerDeps,
): Promise<'SUBMITTED' | 'QUEUED' | 'ERROR' | 'SKIPPED'> {
  const now = deps.now ? deps.now() : new Date();
  const attempts = (doc.submission?.attempts ?? 0) + 1;
  const id = doc._id;

  async function finish(status: 'QUEUED' | 'ERROR', lastError: string, extra: Record<string, unknown> = {}) {
    await Document.updateOne(
      { _id: id, status: 'QUEUED' },
      {
        $set: {
          status,
          'submission.attempts': attempts,
          'submission.lastError': lastError.slice(0, 1000),
          'submission.lockedUntil': null,
          ...extra,
        },
      },
    );
    await writeAudit({
      companyId: String(doc.companyId),
      ownerId: String(doc.ownerId),
      actor: { type: 'drc', id: 'sap-drc' },
      action: 'document.status_change',
      target: { type: 'document', id: String(id), label: doc.docNumber },
      details: {
        from: 'QUEUED',
        to: status,
        status,
        attempt: String(attempts),
        reason: lastError.slice(0, 200),
      },
    });
  }

  try {
    const company = await loadCompanyForDrc(doc.companyId);
    if (!company) return (await finish('ERROR', 'The company no longer exists.'), 'ERROR');
    assertNotSuspended(company);

    const endpoint = endpointFor(company, deps.runtime, deps.keys);
    const missing = missingSettings(endpoint);
    if (missing.length) {
      await finish('ERROR', `SAP DRC settings are missing: ${missing.join(', ')}`);
      return 'ERROR';
    }

    const instanceId = sendInstanceId();
    const uuid = deps.runtime.uuidMode === 'instance' ? instanceId : doc.uuid;
    const ublXml = buildPintAeXml({ ...(doc as unknown as PintInvoice), uuid });
    const seller = endpointIdOf((doc.seller as { endpointId?: string | null } | undefined)?.endpointId);
    const buyer = endpointIdOf((doc.buyer as { endpointId?: string | null } | undefined)?.endpointId);
    if (!seller || !buyer) {
      await finish('ERROR', 'Seller and buyer need endpoint IDs (0235:<TIN>) before sending.');
      return 'ERROR';
    }

    const connector = createDrcConnector({
      endpoint,
      fetchImpl: deps.runtime.fetchImpl,
      timeoutMs: deps.timeoutMs,
    });
    await connector.send({
      ublXml,
      root: doc.docType === 'creditNote' ? 'CreditNote' : 'Invoice',
      customizationId: 'urn:peppol:pint:billing-1@ae-1',
      sender: seller,
      receiver: buyer,
      instanceId,
      createdAt: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    });

    await Document.updateOne(
      { _id: id, status: 'QUEUED' },
      {
        $set: {
          status: 'SUBMITTED',
          payloadXml: ublXml,
          uuid,
          'submission.attempts': attempts,
          'submission.submittedAt': now,
          'submission.drcMessageId': instanceId,
          'submission.lastError': null,
          'submission.nextAttemptAt': null,
          'submission.lockedUntil': null,
        },
      },
    );
    await writeAudit({
      companyId: String(doc.companyId),
      ownerId: String(doc.ownerId),
      actor: { type: 'drc', id: 'sap-drc' },
      action: 'document.status_change',
      target: { type: 'document', id: String(id), label: doc.docNumber },
      details: {
        from: 'QUEUED',
        to: 'SUBMITTED',
        status: 'SUBMITTED',
        attempt: String(attempts),
        ticket: instanceId,
      },
    });
    return 'SUBMITTED';
  } catch (err) {
    if (err instanceof DrcRejection) {
      await finish('ERROR', err.message);
      return 'ERROR';
    }
    if (err instanceof DrcError && err.retryable && attempts < MAX_ATTEMPTS) {
      const nextAttemptAt = new Date(now.getTime() + backoffMs(attempts));
      await finish('QUEUED', err.message, { 'submission.nextAttemptAt': nextAttemptAt });
      return 'QUEUED';
    }
    await finish('ERROR', err instanceof DrcError ? err.message : `Sending failed: ${messageOf(err)}`);
    return 'ERROR';
  }
}

// A valid UAE participant ID (0235:<10-digit TIN>), or null.
function endpointIdOf(value: string | null | undefined): string | null {
  return /^0235:\d{10}$/.test(value ?? '') ? (value as string) : null;
}

// One pass: sends up to `limit` due documents. Returns how many it took.
export async function runSubmitOnce(deps: WorkerDeps, limit = 10): Promise<number> {
  let taken = 0;
  for (let i = 0; i < limit; i += 1) {
    const doc = await claimNext(deps.now ? deps.now() : new Date());
    if (!doc) break;
    taken += 1;
    const outcome = await sendOne(doc, deps);
    deps.logger.info({ document: String(doc._id), outcome }, 'drc submit');
  }
  return taken;
}

// Runs runSubmitOnce on a timer. Returns a stop function that waits for the current pass to end.
export function startSubmitWorker(deps: WorkerDeps, intervalMs = 3000): () => Promise<void> {
  let stopped = false;
  let running: Promise<number> | null = null;
  const tick = () => {
    if (stopped || running) return;
    running = runSubmitOnce(deps)
      .catch((err: unknown) => {
        deps.logger.error({ err: messageOf(err) }, 'submit worker pass failed');
        return 0;
      })
      .finally(() => {
        running = null;
      });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await running;
  };
}
