// The submit worker against the local DRC mock over real HTTP, and the cockpit endpoints that feed it.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/utils/logger.js';
import { Company, Document } from '../../src/models/index.js';
import { startTestDb, type TestDb } from '../helpers/testDb.js';
import { testSettings } from '../helpers/settings.js';
import { makeUser } from '../helpers/people.js';
import { as, signIn, type Actor } from '../helpers/api.js';
import { rawPost } from '../helpers/raw.js';
import { createMockDrc, listenMock, type MockDrc } from '../../src/drc/mockDrc.js';
import {
  MAX_ATTEMPTS,
  runSubmitOnce,
  startSubmitWorker,
  type WorkerDeps,
} from '../../src/workers/submitWorker.js';
import { makeDrcCompany, testDrcRuntime } from '../helpers/drc.js';

let db: TestDb;
let settings: ReturnType<typeof testSettings>;
let mock: MockDrc;
let server: Server;
let baseUrl: string;
const CLIENT_ID = 'mock-client';
const CLIENT_SECRET = 'mock-secret-value';

beforeAll(async () => {
  db = await startTestDb();
  mock = createMockDrc({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  ({ server, baseUrl } = await listenMock(mock));
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.stop();
});
beforeEach(async () => {
  await db.reset();
  mock.reset();
  settings = testSettings();
  current = createApp({ logger: createLogger('silent'), settings, drc: testDrcRuntime() });
});

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function invoice(docNumber: string) {
  return {
    docType: 'invoice',
    docNumber,
    issueDate: '2026-12-01',
    seller: { name: 'Seller LLC', trn: '100000000000001', endpointId: '0235:1000000001' },
    buyer: { name: 'Buyer LLC', trn: '100000000000011', endpointId: '0235:1000000011' },
    paymentMeans: { code: '30' },
    lines: [{ description: 'Service', quantity: 2, unitPrice: 100, vatCategory: 'S', vatRate: 5 }],
  };
}

// A company with its own DRC settings pointing at the mock, and an admin who uploads documents.
let users = 0;
async function setup(options: { suspended?: boolean; withSettings?: boolean; secret?: string } = {}) {
  const keys = settings.userDataKeys;
  const company = await makeDrcCompany({
    participant: '0235:1000000001',
    trn: '100000000000001',
    keys,
    suspended: options.suspended,
    drc:
      options.withSettings === false
        ? undefined
        : {
            baseUrl,
            tokenUrl: `${baseUrl}/oauth/token`,
            clientId: CLIENT_ID,
            clientSecret: options.secret ?? CLIENT_SECRET,
          },
  });
  users += 1;
  const email = `adm${users}@w.example`;
  await makeUser(settings, { role: 'admin', companyId: company._id, email });
  const actor = await signIn(app(), email);
  return { company, actor };
}

// A fresh app per test: the login rate limit is per app.
let current: ReturnType<typeof createApp> | null = null;
function app() {
  if (!current) throw new Error('app not ready');
  return current;
}

async function uploadOne(actor: Actor, docNumber: string): Promise<{ id: string; status: string }> {
  const body = JSON.stringify({ documents: [invoice(docNumber)] });
  const res = await rawPost(
    app(),
    actor,
    `/api/v1/ingest/upload?format=json&expectedSha256=${sha(body)}`,
    body,
    'application/json',
  );
  expect(res.status).toBe(201);
  return res.body.documents[0];
}

function deps(now?: () => Date, runtime = testDrcRuntime()): WorkerDeps {
  return { runtime, keys: settings.userDataKeys, logger: createLogger('silent'), now, timeoutMs: 2000 };
}

async function readyDocument(actor: Actor, docNumber = 'W-1') {
  const doc = await uploadOne(actor, docNumber);
  expect(doc.status).toBe('READY');
  return doc.id;
}

describe('submit and the worker', () => {
  it('submit queues the document; the worker sends it once and records the ticket and the XML sent', async () => {
    const { actor } = await setup();
    const id = await readyDocument(actor);
    const queued = await as(app(), actor).post(`/api/v1/documents/${id}/submit`);
    expect(queued.status).toBe(202);
    expect(queued.body.status).toBe('QUEUED');

    expect(await runSubmitOnce(deps())).toBe(1);
    const doc = await Document.findById(id).select('+payloadXml').lean();
    expect(doc?.status).toBe('SUBMITTED');
    expect(doc?.submission?.drcMessageId).toMatch(/^[0-9A-F]{32}$/);
    expect(doc?.payloadXml).toContain('<cbc:UUID>');
    expect(mock.submissions).toHaveLength(1);
    expect(mock.submissions[0]?.body).toContain(
      `<sh:InstanceIdentifier>${doc?.submission?.drcMessageId}</sh:InstanceIdentifier>`,
    );
  });

  it('a second pass finds nothing to send (no double send)', async () => {
    const { actor } = await setup();
    const id = await readyDocument(actor);
    await as(app(), actor).post(`/api/v1/documents/${id}/submit`);
    expect(await runSubmitOnce(deps())).toBe(1);
    expect(await runSubmitOnce(deps())).toBe(0);
    expect(mock.submissions).toHaveLength(1);
  });

  it('two workers at the same moment send the document once', async () => {
    const { actor } = await setup();
    const id = await readyDocument(actor);
    await as(app(), actor).post(`/api/v1/documents/${id}/submit`);
    const [a, b] = await Promise.all([runSubmitOnce(deps()), runSubmitOnce(deps())]);
    expect(a + b).toBe(1);
    expect(mock.submissions).toHaveLength(1);
  });

  it('a DRC refusal (fault) makes the document ERROR at once with the rule text, and it is not retried', async () => {
    const { actor } = await setup();
    const id = await readyDocument(actor);
    await as(app(), actor).post(`/api/v1/documents/${id}/submit`);
    mock.setMode('reject');
    await runSubmitOnce(deps());
    const doc = await Document.findById(id).lean();
    expect(doc?.status).toBe('ERROR');
    expect(doc?.submission?.lastError).toContain('ibr-143-ae');
    expect(doc?.submission?.attempts).toBe(1);
    expect(mock.submissions).toHaveLength(1);
  });

  it('a retryable failure waits with back-off, and becomes ERROR after the last attempt', async () => {
    const { actor } = await setup();
    const id = await readyDocument(actor);
    await as(app(), actor).post(`/api/v1/documents/${id}/submit`);
    mock.setMode('server_error');
    let clock = Date.now();
    const at = () => new Date(clock);

    await runSubmitOnce(deps(at));
    let doc = await Document.findById(id).lean();
    expect(doc?.status).toBe('QUEUED');
    expect(doc?.submission?.nextAttemptAt?.getTime()).toBeGreaterThan(clock);

    for (let pass = 2; pass <= MAX_ATTEMPTS; pass += 1) {
      clock += 10 * 60_000; // past any back-off
      await runSubmitOnce(deps(at));
    }
    doc = await Document.findById(id).lean();
    expect(doc?.status).toBe('ERROR');
    expect(doc?.submission?.attempts).toBe(MAX_ATTEMPTS);
    expect(mock.submissions).toHaveLength(MAX_ATTEMPTS);
  });

  it('after ERROR, resubmit queues it again and the next pass sends it', async () => {
    const { actor } = await setup();
    const id = await readyDocument(actor);
    await as(app(), actor).post(`/api/v1/documents/${id}/submit`);
    mock.setMode('reject');
    await runSubmitOnce(deps());
    mock.setMode('ok');
    const again = await as(app(), actor).post(`/api/v1/documents/${id}/resubmit`);
    expect(again.status).toBe(202);
    expect(await runSubmitOnce(deps())).toBe(1);
    expect((await Document.findById(id).lean())?.status).toBe('SUBMITTED');
  });

  it('a suspended company is not sent to', async () => {
    const { actor } = await setup();
    const id = await readyDocument(actor);
    await as(app(), actor).post(`/api/v1/documents/${id}/submit`);
    await Company.updateOne({}, { $set: { suspendedAt: new Date() } });
    await runSubmitOnce(deps());
    const doc = await Document.findById(id).lean();
    expect(doc?.status).toBe('ERROR');
    expect(doc?.submission?.lastError).toMatch(/suspended/);
    expect(mock.submissions).toHaveLength(0);
  });

  it('missing DRC settings (no company values, no environment fallback) are named and nothing is sent', async () => {
    const { actor } = await setup({ withSettings: false });
    const id = await readyDocument(actor);
    await as(app(), actor).post(`/api/v1/documents/${id}/submit`);
    await runSubmitOnce(deps());
    const doc = await Document.findById(id).lean();
    expect(doc?.status).toBe('ERROR');
    expect(doc?.submission?.lastError).toMatch(/DRC_BASE_URL/);
    expect(mock.submissions).toHaveLength(0);
  });

  it('a document that is not READY cannot be submitted (409)', async () => {
    const { actor } = await setup();
    const doc = await uploadOne(actor, 'W-BAD');
    await Document.updateOne({ _id: doc.id }, { $set: { status: 'VALIDATION_FAILED' } });
    const res = await as(app(), actor).post(`/api/v1/documents/${doc.id}/submit`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('not_submittable');
  });

  it('the XML of a document is available to its company (stored copy, or built on demand)', async () => {
    const { actor } = await setup();
    const id = await readyDocument(actor);
    const res = await as(app(), actor).get(`/api/v1/documents/${id}/xml`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('<cbc:UUID>');
    expect(res.text).toContain('<Invoice');
  });
});

describe('DRC login test (settings)', () => {
  it('the company login is proven with its own values', async () => {
    const { actor } = await setup();
    const res = await as(app(), actor).post('/api/v1/settings/drc/test');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it('a wrong secret is reported as a login failure (400), no document is sent', async () => {
    const { actor } = await setup({ secret: 'not-the-secret' });
    const res = await as(app(), actor).post('/api/v1/settings/drc/test');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('drc_login_failed');
    expect(mock.submissions).toHaveLength(0);
  });
});

describe('submit guards and the worker timer', () => {
  it('a document without a buyer endpoint is refused at submit (409 not_sendable), not after a failed send', async () => {
    const { actor } = await setup();
    const id = await readyDocument(actor, 'W-NOEP');
    await Document.updateOne({ _id: id }, { $unset: { 'buyer.endpointId': 1 } });
    const res = await as(app(), actor).post(`/api/v1/documents/${id}/submit`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('not_sendable');
    expect((await Document.findById(id).lean())?.status).toBe('READY');
    expect(mock.submissions).toHaveLength(0);
  });

  it('the worker timer sends due documents and stops cleanly', async () => {
    const { actor } = await setup();
    const id = await readyDocument(actor, 'W-TIMER');
    await as(app(), actor).post(`/api/v1/documents/${id}/submit`);
    const stop = startSubmitWorker(
      { runtime: testDrcRuntime(), keys: settings.userDataKeys, logger: createLogger('silent') },
      20,
    );
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && (await Document.findById(id).lean())?.status !== 'SUBMITTED') {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await stop();
    expect((await Document.findById(id).lean())?.status).toBe('SUBMITTED');
    expect(mock.submissions).toHaveLength(1);
  }, 20_000);
});
