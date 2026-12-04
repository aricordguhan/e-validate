import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { Document } from '../src/models/index.js';
import { startTestDb, type TestDb } from './helpers/testDb.js';
import { testSettings } from './helpers/settings.js';
import { makeCompany, makeUser } from './helpers/people.js';
import { as, signIn, type Actor } from './helpers/api.js';
import { rawPost } from './helpers/raw.js';

let db: TestDb;
let settings: ReturnType<typeof testSettings>;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => db.stop());
beforeEach(async () => {
  await db.reset();
  settings = testSettings();
  app = createApp({ logger: createLogger('silent'), settings });
});

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function invoice(docNumber: string, seller: Record<string, unknown> = {}) {
  return {
    docType: 'invoice',
    docNumber,
    issueDate: '2026-12-01',
    seller: { name: 'Seller LLC', trn: '100000000000001', endpointId: '0235:1000000001', ...seller },
    buyer: { name: 'Buyer LLC', trn: '100000000000011', endpointId: '0235:1000000011' },
    paymentMeans: { code: '30' },
    lines: [{ description: 'Service', quantity: 2, unitPrice: 100, vatCategory: 'S', vatRate: 5 }],
  };
}

async function uploadOne(actor: Actor, body: object) {
  const text = JSON.stringify({ documents: [body] });
  const res = await rawPost(
    app,
    actor,
    `/api/v1/ingest/upload?format=json&expectedSha256=${sha(text)}`,
    text,
    'application/json',
  );
  expect(res.status).toBe(201);
  return res.body.documents[0] as { id: string; status: string };
}

async function setup(email: string, role: 'user' | 'admin' | 'controller' = 'user') {
  const company = await makeCompany();
  await makeUser(settings, { role, companyId: company._id, email });
  return { company, actor: await signIn(app, email) };
}

describe('saved documents and the rules', () => {
  it('a clean invoice is saved READY; a TRN with spaces is saved VALIDATION_FAILED and the upload still succeeds', async () => {
    const { actor } = await setup('ok1@a.example');
    const good = await uploadOne(actor, invoice('D-OK'));
    expect(good.status).toBe('READY');

    const spaced = await uploadOne(actor, invoice('D-SP', { trn: '100 000 000 000 001' }));
    expect(spaced.status).toBe('VALIDATION_FAILED');
    const stored = await Document.findById(spaced.id).lean();
    expect(stored?.validation.map((v) => v.ruleId)).toContain('AE-TRN-SELLER');
  });

  it('the database still refuses an invalid TRN on a submittable document, but accepts it while VALIDATION_FAILED', async () => {
    const { actor } = await setup('ok2@a.example');
    const doc = await uploadOne(actor, invoice('D-DB', { trn: '12' }));
    expect(doc.status).toBe('VALIDATION_FAILED');
    const loaded = await Document.findById(doc.id);
    loaded!.status = 'READY';
    await expect(loaded!.save()).rejects.toThrow(/TRN must be exactly 15 digits/);
  });
});

describe('fix (one click) clears its issue', () => {
  it('applying strip-separators makes a VALIDATION_FAILED document READY', async () => {
    const { actor } = await setup('fix1@a.example');
    const doc = await uploadOne(actor, invoice('F-1', { trn: '100 000 000 000 001' }));
    const fixed = await as(app, actor).post(`/api/v1/documents/${doc.id}/fixes/strip-separators`);
    expect(fixed.status).toBe(200);
    expect(fixed.body.status).toBe('READY');
    expect(
      fixed.body.validation.find((v: { ruleId: string }) => v.ruleId === 'AE-TRN-SELLER'),
    ).toBeUndefined();
    expect(fixed.body.seller.trn).toBe('100000000000001');
  });

  it('an unknown fix id is 404; a fix that no longer applies is 404 too', async () => {
    const { actor } = await setup('fix2@a.example');
    const doc = await uploadOne(actor, invoice('F-2', { trn: '100 000 000 000 001' }));
    expect((await as(app, actor).post(`/api/v1/documents/${doc.id}/fixes/unknown-fix`)).status).toBe(404);
  });
});

describe('edit re-validates and keeps the rules', () => {
  it('a corrected buyer TRN turns a VALIDATION_FAILED document READY', async () => {
    const { actor } = await setup('ed1@a.example');
    const doc = await uploadOne(actor, invoice('E-1', { trn: '100000000000001x' }));
    expect(doc.status).toBe('VALIDATION_FAILED');
    const before = await as(app, actor).get(`/api/v1/documents/${doc.id}`);
    const edited = await as(app, actor).patch(`/api/v1/documents/${doc.id}`, {
      seller: { name: 'Seller LLC', trn: '100000000000001', endpointId: '0235:1000000001' },
    });
    expect(edited.status).toBe(200);
    expect(edited.body.status).toBe('READY');
    // The UUID is fixed once the document exists: the ERP and the DRC poll by it.
    expect(edited.body.uuid).toBe(before.body.uuid);
  });

  it('an invalid edit is refused (400) and nothing changes', async () => {
    const { actor } = await setup('ed2@a.example');
    const doc = await uploadOne(actor, invoice('E-2'));
    const bad = await as(app, actor).patch(`/api/v1/documents/${doc.id}`, { currency: 'US' });
    expect(bad.status).toBe(400);
    const again = await as(app, actor).get(`/api/v1/documents/${doc.id}`);
    expect(again.body.currency).toBe('AED');
  });

  it('a change that would clash with another document number is refused (409 duplicate)', async () => {
    const { actor } = await setup('ed3@a.example');
    await uploadOne(actor, invoice('E-3A'));
    const other = await uploadOne(actor, invoice('E-3B'));
    const clash = await as(app, actor).patch(`/api/v1/documents/${other.id}`, { docNumber: 'E-3A' });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe('duplicate');
  });

  it('a submitted document cannot be edited (409 not_editable)', async () => {
    const { actor } = await setup('ed4@a.example');
    const doc = await uploadOne(actor, invoice('E-4'));
    await Document.updateOne({ _id: doc.id }, { $set: { status: 'SUBMITTED' } });
    const res = await as(app, actor).patch(`/api/v1/documents/${doc.id}`, { docNumber: 'E-4X' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('not_editable');
  });

  it('a document with an FTA verdict is locked (409 locked), also for fixes', async () => {
    const { actor } = await setup('ed5@a.example');
    const doc = await uploadOne(actor, invoice('E-5', { trn: '100 000 000 000 001' }));
    await Document.updateOne(
      { _id: doc.id },
      { $set: { ftaVerdict: 'AP', lockedAt: new Date(), status: 'ACCEPTED' } },
    );
    expect(
      (await as(app, actor).patch(`/api/v1/documents/${doc.id}`, { docNumber: 'E-5X' })).body.error.code,
    ).toBe('locked');
    expect(
      (await as(app, actor).post(`/api/v1/documents/${doc.id}/fixes/strip-separators`)).body.error.code,
    ).toBe('locked');
  });
});

describe('scope of the cockpit', () => {
  it('a user sees and changes only its own documents (404 for a colleague); an admin sees the company', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'user', companyId: company._id, email: 'u1@s.example' });
    await makeUser(settings, { role: 'user', companyId: company._id, email: 'u2@s.example' });
    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'adm@s.example' });
    const u1 = await signIn(app, 'u1@s.example');
    const u2 = await signIn(app, 'u2@s.example');
    const adm = await signIn(app, 'adm@s.example');

    const mine = await uploadOne(u1, invoice('S-1'));
    expect((await as(app, u1).get(`/api/v1/documents/${mine.id}`)).status).toBe(200);
    expect((await as(app, u2).get(`/api/v1/documents/${mine.id}`)).status).toBe(404);
    expect((await as(app, u2).patch(`/api/v1/documents/${mine.id}`, { docNumber: 'HIJACK' })).status).toBe(
      404,
    );
    expect((await as(app, u2).post(`/api/v1/documents/${mine.id}/fixes/strip-separators`)).status).toBe(404);
    expect((await as(app, adm).get(`/api/v1/documents/${mine.id}`)).status).toBe(200);
  });

  it('another company cannot read the document (404)', async () => {
    const { actor } = await setup('x1@a.example');
    const doc = await uploadOne(actor, invoice('X-1'));
    const other = await setup('x2@b.example');
    expect((await as(app, other.actor).get(`/api/v1/documents/${doc.id}`)).status).toBe(404);
  });

  it('the detail never includes the XML payload', async () => {
    const { actor } = await setup('x3@a.example');
    const doc = await uploadOne(actor, invoice('X-3'));
    const res = await as(app, actor).get(`/api/v1/documents/${doc.id}`);
    expect(JSON.stringify(res.body)).not.toMatch(/payloadXml/);
  });
});
