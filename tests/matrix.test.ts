// The isolation matrix (phase 9): seven actors against records of their own company, a colleague's record, and
// another company. Each cell states the expected status. 404 means "not visible" (the record may exist elsewhere);
// 403 means "this role may not use this route at all".
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { Types } from 'mongoose';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { Batch, DrcPush, IncomingDocument } from '../src/models/index.js';
import { startTestDb, type TestDb } from './helpers/testDb.js';
import { testSettings } from './helpers/settings.js';
import { encryptValue } from '../src/security/crypto.js';
import { testKeyRing } from './helpers/testDb.js';
import { makeCompany, makeUser } from './helpers/people.js';
import { as, signIn, type Actor } from './helpers/api.js';
import { rawPost } from './helpers/raw.js';
import type { ActorName } from './helpers/matrix.js';

let db: TestDb;
let settings: ReturnType<typeof testSettings>;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  db = await startTestDb();
});
afterAll(() => db.stop());
beforeEach(async () => {
  await db.reset();
  settings = testSettings();
  app = createApp({ logger: createLogger('silent'), settings });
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

async function upload(actor: Actor, docNumber: string): Promise<string> {
  const body = JSON.stringify({ documents: [invoice(docNumber)] });
  const res = await rawPost(
    app,
    actor,
    `/api/v1/ingest/upload?format=json&expectedSha256=${sha(body)}`,
    body,
    'application/json',
  );
  expect(res.status).toBe(201);
  return res.body.documents[0].id as string;
}

interface World {
  actors: Record<ActorName, Actor>;
  docA: string; // company A, uploaded by userA1
  docA2: string; // company A, uploaded by userA2 (a colleague of userA1)
  docB: string; // company B, uploaded by userB
  userA2: string; // a user of company A
  userB: string;
  erpA: string;
  erpB: string;
  batchA: string; // uploaded by userA1
  batchB: string;
  incomingA: string;
  incomingB: string;
  pushA: string;
  pushB: string;
  companyA: string;
  companyB: string;
}

// Two companies, their people, records of each kind. Built through the API where the API makes the record.
async function world(): Promise<World> {
  const a = await makeCompany();
  const b = await makeCompany();
  const make = (
    role: 'superadmin' | 'admin' | 'controller' | 'user',
    companyId: Types.ObjectId | null,
    email: string,
  ) => makeUser(settings, { role, companyId, email });
  const userA1Doc = await make('user', a._id, 'a1@a.example');
  const userA2Doc = await make('user', a._id, 'a2@a.example');
  const userBDoc = await make('user', b._id, 'b1@b.example');
  await make('superadmin', null, 'sa@s.example');
  await make('admin', a._id, 'adminA@a.example');
  await make('controller', a._id, 'ctlA@a.example');
  await make('admin', b._id, 'adminB@b.example');

  const actors = {
    sa: await signIn(app, 'sa@s.example'),
    adminA: await signIn(app, 'adminA@a.example'),
    ctlA: await signIn(app, 'ctlA@a.example'),
    userA1: await signIn(app, 'a1@a.example'),
    userA2: await signIn(app, 'a2@a.example'),
    adminB: await signIn(app, 'adminB@b.example'),
    userB: await signIn(app, 'b1@b.example'),
  };
  const docA = await upload(actors.userA1, 'MX-A1');
  const docA2 = await upload(actors.userA2, 'MX-A2');
  const docB = await upload(actors.userB, 'MX-B1');
  const erpA = (await as(app, actors.adminA).post('/api/v1/erp-systems', { name: 'A-ERP' })).body.erpSystem
    .id as string;
  const erpB = (await as(app, actors.adminB).post('/api/v1/erp-systems', { name: 'B-ERP' })).body.erpSystem
    .id as string;
  const batchA = String((await Batch.findOne({ companyId: a._id, ownerId: userA1Doc._id }))?._id);
  const batchB = String((await Batch.findOne({ companyId: b._id, ownerId: userBDoc._id }))?._id);
  const incomingA = String((await IncomingDocument.create(incomingFor(a._id, 'IN-A'))).id);
  const incomingB = String((await IncomingDocument.create(incomingFor(b._id, 'IN-B'))).id);
  const pushA = String((await DrcPush.create(pushFor(a._id, 'a'))).id);
  const pushB = String((await DrcPush.create(pushFor(b._id, 'b'))).id);
  return {
    actors,
    docA,
    docA2,
    docB,
    userA2: String(userA2Doc._id),
    userB: String(userBDoc._id),
    erpA,
    erpB,
    batchA,
    batchB,
    incomingA,
    incomingB,
    pushA,
    pushB,
    companyA: String(a._id),
    companyB: String(b._id),
  };
}

function incomingFor(companyId: Types.ObjectId, docNumber: string) {
  return {
    companyId,
    uuid: `uuid-${docNumber}`,
    docType: 'invoice' as const,
    docNumber,
    issueDate: new Date('2026-12-01'),
    seller: { name: 'Supplier', trn: '100000000000005' },
    buyer: { name: 'Buyer', trn: '100000000000001' },
    totals: {
      lineExtension: 100,
      taxExclusive: 100,
      vatTotal: 5,
      taxInclusive: 105,
      payable: 105,
      vatBreakdown: [],
    },
  };
}

function pushFor(companyId: Types.ObjectId, tag: string) {
  return {
    companyId,
    sha256: sha(`push-${tag}-${companyId}`),
    rawBodyEnc: encryptValue('<soap:Envelope/>', testKeyRing()),
    kind: 'delivery' as const,
    processing: { status: 'processed' as const },
    receivedAt: new Date(),
  };
}

// The expected status per actor. "A" means the actor's own company; "owner" means the record's uploader.
type Expect = Partial<Record<ActorName, number>>;

interface Row {
  name: string;
  path: (w: World) => string;
  method?: 'get' | 'patch' | 'post';
  body?: object;
  expect: Expect;
}

const ROWS: Row[] = [
  // Documents of company A, uploaded by userA1.
  {
    name: 'doc of A (owner), GET',
    path: (w) => `/api/v1/documents/${w.docA}`,
    expect: { sa: 200, adminA: 200, ctlA: 200, userA1: 200, userA2: 404, adminB: 404, userB: 404 },
  },
  {
    name: 'doc of A (owner), history',
    path: (w) => `/api/v1/documents/${w.docA}/history`,
    expect: { sa: 200, adminA: 200, ctlA: 200, userA1: 200, userA2: 404, adminB: 404, userB: 404 },
  },
  {
    name: 'doc of A (owner), XML',
    path: (w) => `/api/v1/documents/${w.docA}/xml`,
    expect: { sa: 200, adminA: 200, ctlA: 200, userA1: 200, userA2: 404, adminB: 404, userB: 404 },
  },
  {
    name: 'doc of A (owner), PATCH',
    method: 'patch',
    body: { docNumber: 'MX-A1' },
    path: (w) => `/api/v1/documents/${w.docA}`,
    expect: { sa: 200, adminA: 200, ctlA: 200, userA1: 200, userA2: 404, adminB: 404, userB: 404 },
  },
  // Mutating rows: only the actors outside the scope are asserted (the first in-scope actor changes the record).
  {
    name: 'doc of A (owner), discard',
    method: 'post',
    path: (w) => `/api/v1/documents/${w.docA}/discard`,
    expect: { userA2: 404, adminB: 404, userB: 404 },
  },
  // A colleague's document in company A: the user is refused, the company is not.
  {
    name: 'doc of A2 (colleague), GET',
    path: (w) => `/api/v1/documents/${w.docA2}`,
    expect: { sa: 200, adminA: 200, ctlA: 200, userA1: 404, userA2: 200, adminB: 404, userB: 404 },
  },
  {
    name: 'doc of A2 (colleague), submit',
    method: 'post',
    path: (w) => `/api/v1/documents/${w.docA2}/submit`,
    expect: { userA1: 404, adminB: 404, userB: 404 },
  },
  // A document of company B.
  {
    name: 'doc of B, GET',
    path: (w) => `/api/v1/documents/${w.docB}`,
    expect: { sa: 200, adminA: 404, ctlA: 404, userA1: 404, userA2: 404, adminB: 200, userB: 200 },
  },
  {
    name: 'doc of B, PATCH',
    method: 'patch',
    body: { docNumber: 'MX-B1' },
    path: (w) => `/api/v1/documents/${w.docB}`,
    expect: { sa: 200, adminA: 404, ctlA: 404, userA1: 404, userA2: 404, adminB: 200, userB: 200 },
  },
  {
    name: 'doc of B, submit',
    method: 'post',
    path: (w) => `/api/v1/documents/${w.docB}/submit`,
    expect: { adminA: 404, ctlA: 404, userA1: 404, userA2: 404 },
  },
  {
    name: 'doc of B, XML',
    path: (w) => `/api/v1/documents/${w.docB}/xml`,
    expect: { sa: 200, adminA: 404, ctlA: 404, userA1: 404, userA2: 404, adminB: 200, userB: 200 },
  },
  // Batches (uploads).
  {
    name: 'batch of A (uploaded by userA1), GET',
    path: (w) => `/api/v1/batches/${w.batchA}`,
    expect: { sa: 200, adminA: 200, ctlA: 200, userA1: 200, userA2: 404, adminB: 404, userB: 404 },
  },
  {
    name: 'batch of B, GET',
    path: (w) => `/api/v1/batches/${w.batchB}`,
    expect: { sa: 200, adminA: 404, ctlA: 404, userA1: 404, userA2: 404, adminB: 200, userB: 200 },
  },
  // Incoming supplier invoices: never for a user.
  {
    name: 'incoming of A, GET',
    path: (w) => `/api/v1/incoming/${w.incomingA}`,
    expect: { sa: 200, adminA: 200, ctlA: 200, userA1: 403, userA2: 403, adminB: 404, userB: 403 },
  },
  {
    name: 'incoming of B, GET',
    path: (w) => `/api/v1/incoming/${w.incomingB}`,
    expect: { sa: 200, adminA: 404, ctlA: 404, userA1: 403, userA2: 403, adminB: 200, userB: 403 },
  },
  // DRC push log: admins and super admins only.
  {
    name: 'push of A, GET',
    path: (w) => `/api/v1/drc/pushes/${w.pushA}`,
    expect: { sa: 200, adminA: 200, ctlA: 403, userA1: 403, userA2: 403, adminB: 404, userB: 403 },
  },
  {
    name: 'push of B, GET',
    path: (w) => `/api/v1/drc/pushes/${w.pushB}`,
    expect: { sa: 200, adminA: 404, ctlA: 403, userA1: 403, userA2: 403, adminB: 200, userB: 403 },
  },
  // ERP systems and users: admins of their own company.
  {
    name: 'ERP of A, rename',
    method: 'patch',
    body: { name: 'A-ERP-2' },
    path: (w) => `/api/v1/erp-systems/${w.erpA}`,
    expect: { sa: 200, adminA: 200, ctlA: 403, userA1: 403, userA2: 403, adminB: 404, userB: 403 },
  },
  {
    name: 'ERP of B, rename',
    method: 'patch',
    body: { name: 'B-ERP-2' },
    path: (w) => `/api/v1/erp-systems/${w.erpB}`,
    expect: { sa: 200, adminA: 404, ctlA: 403, userA1: 403, userA2: 403, adminB: 200, userB: 403 },
  },
  // Users routes are open to every signed-in user: each sees itself; a colleague is not visible (404).
  {
    name: 'user of B, GET',
    path: (w) => `/api/v1/users/${w.userB}`,
    expect: { sa: 200, adminA: 404, ctlA: 404, userA1: 404, userA2: 404, adminB: 200, userB: 200 },
  },
  {
    name: 'colleague user of A, GET',
    path: (w) => `/api/v1/users/${w.userA2}`,
    expect: { sa: 200, adminA: 200, ctlA: 404, userA1: 404, userA2: 200, adminB: 404, userB: 404 },
  },
  // Companies: super admins only.
  {
    name: 'company A, GET',
    path: (w) => `/api/v1/companies/${w.companyA}`,
    expect: { sa: 200, adminA: 403, ctlA: 403, userA1: 403, userA2: 403, adminB: 403, userB: 403 },
  },
  // Cockpit list: the list of company A never shows B and a user never shows a colleague.
  {
    name: 'cockpit list',
    path: () => '/api/v1/documents',
    expect: { sa: 200, adminA: 200, ctlA: 200, userA1: 200, userA2: 200, adminB: 200, userB: 200 },
  },
  // Audit trail.
  {
    name: 'audit trail',
    path: () => '/api/v1/audit',
    expect: { sa: 200, adminA: 200, ctlA: 200, userA1: 200, userA2: 200, adminB: 200, userB: 200 },
  },
];

describe('isolation matrix: each actor against each record', () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
  });

  for (const row of ROWS) {
    it(row.name, async () => {
      const actors = new Map<string, Actor>(Object.entries(w.actors));
      for (const [name, expected] of Object.entries(row.expect)) {
        const actor = actors.get(name);
        if (!actor || expected === undefined) continue;
        const path = row.path(w);
        const method = row.method ?? 'get';
        const res = await (method === 'get'
          ? as(app, actor).get(path)
          : method === 'patch'
            ? as(app, actor).patch(path, row.body ?? {})
            : as(app, actor).post(path, row.body ?? {}));
        expect({ actor: name, status: res.status }).toEqual({ actor: name, status: expected });
      }
    });
  }
});

describe('the lists never mix companies or colleagues', () => {
  it('the cockpit list of company A never contains a document of B; a user sees only its own', async () => {
    const w = await world();
    const adminA = await as(app, w.actors.adminA).get('/api/v1/documents');
    const numbers = adminA.body.items.map((i: { docNumber: string }) => i.docNumber);
    expect(numbers).toEqual(expect.arrayContaining(['MX-A1', 'MX-A2']));
    expect(numbers).not.toContain('MX-B1');
    const userA1 = await as(app, w.actors.userA1).get('/api/v1/documents');
    expect(userA1.body.items.map((i: { docNumber: string }) => i.docNumber)).toEqual(['MX-A1']);
  });

  it('the audit trail of company A has no entry about B, and a user has only entries about its own documents', async () => {
    const w = await world();
    const adminA = await as(app, w.actors.adminA).get('/api/v1/audit?pageSize=100');
    expect(adminA.body.items.every((e: { companyId: string }) => e.companyId === w.companyA)).toBe(true);
    const userA1 = await as(app, w.actors.userA1).get('/api/v1/audit?pageSize=100');
    expect(userA1.body.items.every((e: { target: { type: string } }) => e.target.type === 'document')).toBe(
      true,
    );
    expect(userA1.body.items.every((e: { target: { label: string } }) => e.target.label === 'MX-A1')).toBe(
      true,
    );
  });

  it('the DRC settings for an admin are its own company, whatever companyId is sent', async () => {
    const w = await world();
    const res = await as(app, w.actors.adminA).get(`/api/v1/settings/drc?companyId=${w.companyB}`);
    expect(res.status).toBe(200);
    expect(res.body.peppolParticipantId).not.toBe(undefined);
    expect(JSON.stringify(res.body)).not.toContain(w.companyB);
  });
});
