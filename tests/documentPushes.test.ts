// SAP DRC messages of a document: encrypted at rest, listed and read per document, scoped, and migrated.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { Company, Document, DrcPush } from '../src/models/index.js';
import { openPushBody, sealPushBody, MAX_PUSH_BODY_BYTES } from '../src/services/drcPushBody.js';
import { encryptLegacyPushBodies } from '../src/migrations/pushBodies.js';
import { startTestDb, testKeyRing, type TestDb } from './helpers/testDb.js';
import { testSettings } from './helpers/settings.js';
import { makeUser } from './helpers/people.js';
import { as, signIn, type Actor } from './helpers/api.js';
import { rawPost } from './helpers/raw.js';
import { fixture, makeDrcCompany, PUSH_TOKEN, SEND_SYSTEM, testDrcRuntime, TICKET } from './helpers/drc.js';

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
  app = createApp({ logger: createLogger('silent'), settings, drc: testDrcRuntime() });
});

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
let people = 0;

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

async function uploadOne(actor: Actor, docNumber: string) {
  const body = JSON.stringify({ documents: [invoice(docNumber)] });
  const res = await rawPost(
    app,
    actor,
    `/api/v1/ingest/upload?format=json&expectedSha256=${sha(body)}`,
    body,
    'application/json',
  );
  expect(res.status).toBe(201);
  return res.body.documents[0] as { id: string };
}

// Company A (the fixtures are sent for it), its admin and a user, and an admin of company B.
async function world() {
  await makeDrcCompany({
    participant: '0235:1000000001',
    trn: '100000000000001',
    keys: settings.userDataKeys,
  });
  const b = await makeDrcCompany({
    participant: '0235:1000000002',
    trn: '100000000000002',
    keys: settings.userDataKeys,
  });
  people += 1;
  const a = await Company.findOne({ trn: '100000000000001' });
  await makeUser(settings, { role: 'admin', companyId: a!._id, email: `dpa${people}@p.example` });
  await makeUser(settings, { role: 'user', companyId: a!._id, email: `dpu${people}@p.example` });
  await makeUser(settings, { role: 'admin', companyId: b._id, email: `dpb${people}@p.example` });
  return {
    adminA: await signIn(app, `dpa${people}@p.example`),
    userA: await signIn(app, `dpu${people}@p.example`),
    adminB: await signIn(app, `dpb${people}@p.example`),
  };
}

// A document of company A that has been sent, with the ticket the delivery receipt refers to.
async function sentDocument(actor: Actor, docNumber: string) {
  const doc = await uploadOne(actor, docNumber);
  await Document.updateOne(
    { _id: doc.id },
    {
      $set: { status: 'SUBMITTED', 'submission.drcMessageId': TICKET, 'submission.submittedAt': new Date() },
    },
  );
  return doc.id;
}

const push = (body: string) =>
  request(app)
    .post(`/api/v1/drc/push/${PUSH_TOKEN}`)
    .set('Content-Type', 'text/xml; charset=utf-8')
    .set('systemid', SEND_SYSTEM)
    .send(body);

describe('sealing a push body', () => {
  it('round-trips, stores no plain text, and refuses a tampered value', () => {
    const keys = testKeyRing();
    const raw = '<soap:Envelope>DEMO-INV-0016 secret-looking body</soap:Envelope>';
    const sealed = sealPushBody(raw, keys);
    expect(sealed.bytes).toBe(Buffer.byteLength(raw));
    expect(JSON.stringify(sealed.enc)).not.toContain('DEMO-INV');
    expect(openPushBody(sealed.enc, keys)).toBe(raw);
    const tampered = { ...sealed.enc, data: Buffer.from('forged').toString('base64') };
    expect(() => openPushBody(tampered, keys)).toThrow();
  });

  it('refuses a body larger than the stored limit', () => {
    const big = 'x'.repeat(MAX_PUSH_BODY_BYTES + 1);
    expect(() => sealPushBody(big, testKeyRing())).toThrow(/larger than the stored limit/);
  });
});

describe('a delivery receipt is stored encrypted and listed on its document', () => {
  it('the stored row holds no plain body and no plain text from the message', async () => {
    const { adminA } = await world();
    await sentDocument(adminA, 'DEMO-INV-0016');
    const res = await push(fixture('anon-push-36-delivery-receipt.xml'));
    expect(res.text).toContain('<Status>SUCCESS</Status>');
    const stored = await DrcPush.collection.findOne({ kind: 'delivery' });
    expect(stored).toBeTruthy();
    expect(stored!.rawBody).toBeUndefined();
    expect(typeof stored!.bodyBytes).toBe('number');
    expect(JSON.stringify(stored)).not.toContain('<soap:Envelope');
    expect(JSON.stringify(stored)).not.toContain('<Action>');
  });

  it('the document lists the message for its admin and its user; another company gets 404', async () => {
    const { adminA, userA, adminB } = await world();
    const docId = await sentDocument(adminA, 'DEMO-INV-0016');
    await push(fixture('anon-push-36-delivery-receipt.xml'));

    const list = await as(app, adminA).get(`/api/v1/documents/${docId}/pushes`);
    expect(list.status).toBe(200);
    expect(list.body.pushes).toHaveLength(1);
    expect(list.body.pushes[0]).toMatchObject({ kind: 'delivery', status: 'processed' });
    expect(list.body.pushes[0].bytes).toBeGreaterThan(0);

    expect((await as(app, userA).get(`/api/v1/documents/${docId}/pushes`)).status).toBe(404);
    expect((await as(app, adminB).get(`/api/v1/documents/${docId}/pushes`)).status).toBe(404);
  });

  it('the content is the business XML, inline by default and an attachment with download=1', async () => {
    const { adminA, adminB } = await world();
    const docId = await sentDocument(adminA, 'DEMO-INV-0016');
    await push(fixture('anon-push-36-delivery-receipt.xml'));
    const list = await as(app, adminA).get(`/api/v1/documents/${docId}/pushes`);
    const pushId = list.body.pushes[0].id as string;

    const inline = await as(app, adminA).get(`/api/v1/documents/${docId}/pushes/${pushId}/content`);
    expect(inline.status).toBe(200);
    expect(inline.headers['content-type']).toContain('application/xml');
    expect(inline.headers['content-disposition']).toBeUndefined();
    expect(inline.text).toContain('DeliveryReport');

    const download = await as(app, adminA).get(
      `/api/v1/documents/${docId}/pushes/${pushId}/content?download=1`,
    );
    expect(download.headers['content-disposition']).toMatch(
      /^attachment; filename="DEMO-INV-0016-delivery\.xml"$/,
    );

    expect((await as(app, adminB).get(`/api/v1/documents/${docId}/pushes/${pushId}/content`)).status).toBe(
      404,
    );
  });

  it('a message that belongs to another document is 404 on this one', async () => {
    const { adminA } = await world();
    const first = await sentDocument(adminA, 'DEMO-INV-0016');
    await push(fixture('anon-push-36-delivery-receipt.xml'));
    const pushId = (await as(app, adminA).get(`/api/v1/documents/${first}/pushes`)).body.pushes[0]
      .id as string;
    const other = await uploadOne(adminA, 'DEMO-OTHER');
    expect((await as(app, adminA).get(`/api/v1/documents/${other.id}/pushes/${pushId}/content`)).status).toBe(
      404,
    );
  });
});

describe('the migration encrypts bodies stored before this change', () => {
  it('moves a plain rawBody into rawBodyEnc, keeps the size, and is idempotent', async () => {
    const keys = testKeyRing();
    const raw = '<soap:Envelope>legacy body</soap:Envelope>';
    const id = new Types.ObjectId();
    await DrcPush.collection.insertOne({
      _id: id,
      sha256: sha(raw),
      rawBody: raw,
      kind: 'unknown',
      processing: { status: 'processed' },
      receivedAt: new Date(),
    } as never);

    expect(await encryptLegacyPushBodies(DrcPush, keys)).toBe(1);
    const row = await DrcPush.collection.findOne({ _id: id });
    expect(row!.rawBody).toBeUndefined();
    expect(row!.bodyBytes).toBe(Buffer.byteLength(raw));
    expect(openPushBody(row!.rawBodyEnc, keys)).toBe(raw);

    expect(await encryptLegacyPushBodies(DrcPush, keys)).toBe(0);
  });
});
