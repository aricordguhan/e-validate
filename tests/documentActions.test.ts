// Bulk actions, CSV export, check status and cancel on the Cockpit. Every rule and every scope check applies per document.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { Document } from '../src/models/index.js';
import { csvCell } from '../src/services/documentExportService.js';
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
afterAll(() => db.stop());
beforeEach(async () => {
  await db.reset();
  settings = testSettings();
  app = createApp({ logger: createLogger('silent'), settings });
});

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function invoice(docNumber: string, extra: { trn?: string; buyerName?: string } = {}) {
  return {
    docType: 'invoice',
    docNumber,
    issueDate: '2026-12-01',
    seller: { name: 'Seller LLC', trn: extra.trn ?? '100000000000001', endpointId: '0235:1000000001' },
    buyer: { name: extra.buyerName ?? 'Buyer LLC', trn: '100000000000011', endpointId: '0235:1000000011' },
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

async function setup(email: string) {
  const company = await makeCompany();
  await makeUser(settings, { role: 'admin', companyId: company._id, email });
  await makeUser(settings, { role: 'user', companyId: company._id, email: `user-${email}` });
  return { actor: await signIn(app, email), userActor: await signIn(app, `user-${email}`) };
}

describe('bulk actions', () => {
  it('each document gets its own result: a ready one is sent, a failed one says why', async () => {
    const { actor } = await setup('bulk1@a.example');
    const ready = await uploadOne(actor, invoice('B-READY'));
    const failed = await uploadOne(actor, invoice('B-FAILED', { trn: '100 000 000 000 001' }));
    const res = await as(app, actor).post('/api/v1/documents/bulk', {
      action: 'submit',
      ids: [ready.id, failed.id],
    });
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.results.map((r: { id: string }) => [r.id, r]));
    expect(byId[ready.id]).toMatchObject({ ok: true });
    expect(byId[failed.id]).toMatchObject({ ok: false, code: 'not_submittable' });
  });

  it('revalidate runs on each document; discard keeps the reason', async () => {
    const { actor } = await setup('bulk2@a.example');
    const a = await uploadOne(actor, invoice('B-2A'));
    const b = await uploadOne(actor, invoice('B-2B'));
    const revalidated = await as(app, actor).post('/api/v1/documents/bulk', {
      action: 'revalidate',
      ids: [a.id, b.id],
    });
    expect(revalidated.body.results.every((r: { ok: boolean }) => r.ok)).toBe(true);

    const discarded = await as(app, actor).post('/api/v1/documents/bulk', {
      action: 'discard',
      ids: [a.id, b.id],
      reason: 'duplicate upload',
    });
    expect(discarded.body.results.every((r: { ok: boolean }) => r.ok)).toBe(true);
    const stored = await Document.findById(a.id).lean();
    expect(stored?.status).toBe('DISCARDED');
  });

  it("another company's document is a per-document 404; the others still run", async () => {
    const { actor } = await setup('bulk3@a.example');
    const mine = await uploadOne(actor, invoice('B-3A'));
    const other = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: other._id, email: 'bulk3@b.example' });
    const theirs = await uploadOne(await signIn(app, 'bulk3@b.example'), invoice('B-3B'));
    const res = await as(app, actor).post('/api/v1/documents/bulk', {
      action: 'revalidate',
      ids: [mine.id, theirs.id],
    });
    const byId = Object.fromEntries(res.body.results.map((r: { id: string }) => [r.id, r]));
    expect(byId[mine.id]).toMatchObject({ ok: true });
    expect(byId[theirs.id]).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('refuses more than 100 documents, an empty list, an unknown action and an unknown field', async () => {
    const { actor } = await setup('bulk4@a.example');
    const many = Array.from({ length: 101 }, () => new Types.ObjectId().toHexString());
    expect(
      (await as(app, actor).post('/api/v1/documents/bulk', { action: 'submit', ids: many })).status,
    ).toBe(400);
    expect((await as(app, actor).post('/api/v1/documents/bulk', { action: 'submit', ids: [] })).status).toBe(
      400,
    );
    expect(
      (await as(app, actor).post('/api/v1/documents/bulk', { action: 'delete', ids: [many[0]] })).status,
    ).toBe(400);
    expect(
      (await as(app, actor).post('/api/v1/documents/bulk', { action: 'submit', ids: [many[0]], extra: 1 }))
        .status,
    ).toBe(400);
  });

  it('cancel at authority is refused for every document, and nothing changes', async () => {
    const { actor } = await setup('bulk5@a.example');
    const doc = await uploadOne(actor, invoice('B-5'));
    const res = await as(app, actor).post('/api/v1/documents/bulk', { action: 'cancel', ids: [doc.id] });
    expect(res.body.results[0]).toMatchObject({ ok: false, code: 'cancel_not_allowed' });
    expect((await Document.findById(doc.id).lean())?.status).toBe('READY');
  });
});

describe('check status and cancel', () => {
  it('check status is refused unless the document is SUBMITTED (old app message)', async () => {
    const { actor } = await setup('stat1@a.example');
    const doc = await uploadOne(actor, invoice('S-1'));
    const res = await as(app, actor).post(`/api/v1/documents/${doc.id}/check-status`);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe('Cannot refresh a document in status READY');
  });

  it('check status of a SUBMITTED document writes STATUS_CHECKED, without calling SAP DRC', async () => {
    const { actor } = await setup('stat3@a.example');
    const doc = await uploadOne(actor, invoice('S-3'));
    await Document.updateOne({ _id: new Types.ObjectId(doc.id) }, { $set: { status: 'SUBMITTED' } });
    const res = await as(app, actor).post(`/api/v1/documents/${doc.id}/check-status`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'SUBMITTED', ftaVerdict: null });
    expect(res.body.note).toContain('does not poll');
    const { AuditLog } = await import('../src/models/index.js');
    const entry = await AuditLog.findOne({ 'target.id': doc.id, action: 'document.status_checked' }).lean();
    expect(entry).toBeTruthy();
  });

  it('check status for another company is 404', async () => {
    const { actor } = await setup('stat2@a.example');
    const doc = await uploadOne(actor, invoice('S-2'));
    const other = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: other._id, email: 'stat2@b.example' });
    const res = await as(app, await signIn(app, 'stat2@b.example')).post(
      `/api/v1/documents/${doc.id}/check-status`,
    );
    expect(res.status).toBe(404);
  });

  it('cancel answers 409 with the old credit-note message; another company gets 404', async () => {
    const { actor } = await setup('cancel1@a.example');
    const doc = await uploadOne(actor, invoice('C-1'));
    const res = await as(app, actor).post(`/api/v1/documents/${doc.id}/cancel`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('cancel_not_allowed');
    expect(res.body.error.message).toContain('issue a credit note instead');
    const other = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: other._id, email: 'cancel1@b.example' });
    expect(
      (await as(app, await signIn(app, 'cancel1@b.example')).post(`/api/v1/documents/${doc.id}/cancel`))
        .status,
    ).toBe(404);
  });
});

describe('CSV export', () => {
  it('lists the documents the actor may see, with a header and the Cockpit filter', async () => {
    const { actor, userActor } = await setup('exp1@a.example');
    await uploadOne(actor, invoice('E-ADMIN'));
    await uploadOne(userActor, invoice('E-USER'));
    const res = await as(app, actor).get('/api/v1/documents/export.csv');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toBe('attachment; filename="documents.csv"');
    expect(res.text.split('\r\n')[0]).toBe(
      'Number,Type,Status,Issue date,Currency,Buyer,Payable,Source,FTA verdict,Issues',
    );
    expect(res.text).toContain('E-ADMIN');
    expect(res.text).toContain('E-USER');

    const own = await as(app, userActor).get('/api/v1/documents/export.csv');
    expect(own.text).toContain('E-USER');
    expect(own.text).not.toContain('E-ADMIN');
  });

  it('a cell that could run as a formula is written as text', async () => {
    const { actor } = await setup('exp2@a.example');
    await uploadOne(actor, invoice('E-FORMULA', { buyerName: '=HYPERLINK("http://x","go")' }));
    const res = await as(app, actor).get('/api/v1/documents/export.csv');
    expect(res.text).toContain(`'=HYPERLINK`);
    expect(res.text).not.toMatch(/(^|,)=HYPERLINK/m);
  });

  it('csvCell escapes the formula starts and quotes a cell that has a comma or quote', () => {
    expect(csvCell('=1+1')).toBe("'=1+1");
    expect(csvCell('-2')).toBe("'-2");
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell(42)).toBe('42');
    expect(csvCell(null)).toBe('');
  });
});
