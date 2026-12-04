// Cockpit list, discard, history, the audit trail and the dashboard, with the scope rules for each role.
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
afterAll(() => db.stop());
beforeEach(async () => {
  await db.reset();
  settings = testSettings();
  app = createApp({ logger: createLogger('silent'), settings });
});

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
let people = 0;

function invoice(docNumber: string, buyer = 'Buyer LLC') {
  return {
    docType: 'invoice',
    docNumber,
    issueDate: '2026-12-01',
    seller: { name: 'Seller LLC', trn: '100000000000001', endpointId: '0235:1000000001' },
    buyer: { name: buyer, trn: '100000000000011', endpointId: '0235:1000000011' },
    paymentMeans: { code: '30' },
    lines: [{ description: 'Service', quantity: 2, unitPrice: 100, vatCategory: 'S', vatRate: 5 }],
  };
}

async function upload(actor: Actor, body: object) {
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

// One company with an admin and two users.
async function company() {
  const c = await makeCompany();
  people += 1;
  const admin = `adm${people}@c.example`;
  const u1 = `u1-${people}@c.example`;
  const u2 = `u2-${people}@c.example`;
  await makeUser(settings, { role: 'admin', companyId: c._id, email: admin });
  await makeUser(settings, { role: 'user', companyId: c._id, email: u1 });
  await makeUser(settings, { role: 'user', companyId: c._id, email: u2 });
  return { c, admin: await signIn(app, admin), u1: await signIn(app, u1), u2: await signIn(app, u2) };
}

describe('cockpit list', () => {
  it('a user lists only its own documents; the admin lists the company', async () => {
    const { u1, u2, admin } = await company();
    await upload(u1, invoice('L-1'));
    await upload(u2, invoice('L-2'));
    const mine = await as(app, u1).get('/api/v1/documents');
    expect(mine.body.items.map((i: { docNumber: string }) => i.docNumber)).toEqual(['L-1']);
    const all = await as(app, admin).get('/api/v1/documents');
    expect(all.body.total).toBe(2);
    expect(all.body.items[0]).not.toHaveProperty('lines');
  });

  it('filters by status and searches by number or buyer name', async () => {
    const { u1 } = await company();
    await upload(u1, invoice('S-1', 'Alpha Trading'));
    await upload(u1, invoice('S-2', 'Beta Trading'));
    const byName = await as(app, u1).get('/api/v1/documents?q=alpha');
    expect(byName.body.items.map((i: { docNumber: string }) => i.docNumber)).toEqual(['S-1']);
    const ready = await as(app, u1).get('/api/v1/documents?status=READY');
    expect(ready.body.total).toBe(2);
    const failed = await as(app, u1).get('/api/v1/documents?status=VALIDATION_FAILED');
    expect(failed.body.total).toBe(0);
  });

  it('another company sees nothing', async () => {
    const { u1 } = await company();
    await upload(u1, invoice('X-1'));
    const other = await company();
    expect((await as(app, other.admin).get('/api/v1/documents')).body.total).toBe(0);
  });
});

describe('discard', () => {
  it('a READY document can be discarded; it is final and no longer editable', async () => {
    const { u1 } = await company();
    const doc = await upload(u1, invoice('D-1'));
    const res = await as(app, u1).post(`/api/v1/documents/${doc.id}/discard`, { reason: 'duplicate' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('DISCARDED');
    const edit = await as(app, u1).patch(`/api/v1/documents/${doc.id}`, { docNumber: 'D-2' });
    expect(edit.status).toBe(409);
  });

  it('a submitted document cannot be discarded (409)', async () => {
    const { u1 } = await company();
    const doc = await upload(u1, invoice('D-2'));
    await Document.updateOne({ _id: doc.id }, { $set: { status: 'SUBMITTED' } });
    const res = await as(app, u1).post(`/api/v1/documents/${doc.id}/discard`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('not_discardable');
  });

  it('another user cannot discard it (404)', async () => {
    const { u1, u2 } = await company();
    const doc = await upload(u1, invoice('D-3'));
    expect((await as(app, u2).post(`/api/v1/documents/${doc.id}/discard`)).status).toBe(404);
  });
});

describe('history and the audit trail', () => {
  it('the history lists the upload and the discard, in time order', async () => {
    const { u1 } = await company();
    const doc = await upload(u1, invoice('H-1'));
    await as(app, u1).post(`/api/v1/documents/${doc.id}/discard`);
    const res = await as(app, u1).get(`/api/v1/documents/${doc.id}/history`);
    expect(res.status).toBe(200);
    const actions = res.body.events.map((e: { action: string }) => e.action);
    expect(actions).toContain('document.ingest');
    expect(actions).toContain('document.discard');
    expect(actions.indexOf('document.ingest')).toBeLessThan(actions.indexOf('document.discard'));
  });

  it('the audit trail: a user sees only entries about its own documents; the admin sees the company', async () => {
    const { u1, u2, admin } = await company();
    await upload(u1, invoice('A-1'));
    await upload(u2, invoice('A-2'));
    const user = await as(app, u1).get('/api/v1/audit');
    expect(user.status).toBe(200);
    expect(user.body.items.every((e: { target: { label: string } }) => e.target.label === 'A-1')).toBe(true);
    const entries = await as(app, admin).get('/api/v1/audit?action=document.ingest');
    expect(entries.body.total).toBe(2);
  });
});

describe('dashboard', () => {
  it('counts by status, the totals and what needs attention', async () => {
    const { u1, admin } = await company();
    await upload(u1, invoice('Z-1'));
    const bad = await upload(u1, { ...invoice('Z-2'), seller: { ...invoice('Z-2').seller, trn: '12' } });
    expect(bad.status).toBe('VALIDATION_FAILED');
    const res = await as(app, admin).get('/api/v1/dashboard/stats?period=month');
    expect(res.status).toBe(200);
    expect(res.body.totals.documents).toBe(2);
    expect(res.body.needsAttention.validationFailed).toBe(1);
    expect(res.body.byStatus.find((s: { status: string }) => s.status === 'READY').count).toBe(1);
    expect(res.body.byCompany).toBeNull();
    const mine = await as(app, u1).get('/api/v1/dashboard/stats');
    expect(mine.body.totals.documents).toBe(2);
  });
});
