// The printable invoice: one HTML page, every value escaped, its own headers, scoped like the rest of the Cockpit.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { esc, renderInvoiceHtml } from '../src/services/printableInvoice.js';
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

function invoice(docNumber: string, buyerName = 'Buyer LLC') {
  return {
    docType: 'invoice',
    docNumber,
    issueDate: '2026-12-01',
    seller: { name: 'Seller LLC', trn: '100000000000001', endpointId: '0235:1000000001' },
    buyer: { name: buyerName, trn: '100000000000011', endpointId: '0235:1000000011' },
    paymentMeans: { code: '30', iban: 'AE070331234567890123456' },
    lines: [{ description: 'Consulting', quantity: 2, unitPrice: 100, vatCategory: 'S', vatRate: 5 }],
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
  return res.body.documents[0] as { id: string };
}

async function setup(email: string) {
  const company = await makeCompany();
  await makeUser(settings, { role: 'admin', companyId: company._id, email });
  await makeUser(settings, { role: 'user', companyId: company._id, email: `u-${email}` });
  return { actor: await signIn(app, email), userActor: await signIn(app, `u-${email}`) };
}

describe('esc', () => {
  it('escapes the five HTML characters and nothing else', () => {
    expect(esc(`<a href="x">Tom & 'Jerry'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;Tom &amp; &#39;Jerry&#39;&lt;/a&gt;',
    );
    expect(esc(null)).toBe('');
    expect(esc(105)).toBe('105');
  });
});

describe('renderInvoiceHtml (pure)', () => {
  const source = {
    edocId: 'EDOC-AE-ABCD2345',
    docType: 'creditNote',
    docNumber: 'CN-1',
    issueDate: new Date('2026-12-01T00:00:00Z'),
    currency: 'AED',
    seller: { name: 'Seller <b>LLC</b>', trn: '100000000000001' },
    buyer: { name: 'Buyer' },
    lines: [
      {
        lineNo: 1,
        description: '<img src=x onerror=alert(1)>',
        quantity: 1,
        unitPrice: { toString: () => '10.00' },
        vatCategory: 'S',
        vatRate: 5,
        lineNet: { toString: () => '10.00' },
      },
    ],
    totals: { taxExclusive: '10.00', vatTotal: '0.50', taxInclusive: '10.50', payable: '10.50' },
  };
  it('uses the credit note title, escapes every party and line value, and has no script', () => {
    const html = renderInvoiceHtml(source);
    expect(html).toContain('<h1>Credit note</h1>');
    expect(html).toContain('Seller &lt;b&gt;LLC&lt;/b&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
    expect(html).toContain('EDOC-AE-ABCD2345');
    expect(html).toContain('10.50 AED');
  });
});

describe('GET /api/v1/documents/:id/printable', () => {
  it('returns a self-contained HTML page with its own security headers', async () => {
    const { actor } = await setup('print1@a.example');
    const doc = await uploadOne(actor, invoice('P-1'));
    const res = await as(app, actor).get(`/api/v1/documents/${doc.id}/printable`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-disposition']).toBeUndefined();
    expect(res.text).toContain('<h1>Tax invoice</h1>');
    expect(res.text).toContain('Consulting');
    expect(res.text).toContain('AE070331234567890123456');
    expect(res.text).toMatch(/EDOC-AE-[A-HJ-NP-Z2-9]{8}/);
    expect(res.text).not.toContain('<script');
  });

  it('a hostile buyer name is shown as text, not markup', async () => {
    const { actor } = await setup('print2@a.example');
    const doc = await uploadOne(actor, invoice('P-2', '<img src=x onerror=alert(1)>'));
    const res = await as(app, actor).get(`/api/v1/documents/${doc.id}/printable`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(res.text).not.toContain('<img src=x');
  });

  it('download=1 is an attachment named after the document', async () => {
    const { actor } = await setup('print3@a.example');
    const doc = await uploadOne(actor, invoice('P-3'));
    const res = await as(app, actor).get(`/api/v1/documents/${doc.id}/printable?download=1`);
    expect(res.headers['content-disposition']).toBe('attachment; filename="P-3.html"');
  });

  it('a user who did not upload the document gets 404; another company gets 404', async () => {
    const { actor, userActor } = await setup('print4@a.example');
    const doc = await uploadOne(actor, invoice('P-4'));
    expect((await as(app, userActor).get(`/api/v1/documents/${doc.id}/printable`)).status).toBe(404);

    const other = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: other._id, email: 'print4@b.example' });
    const otherActor = await signIn(app, 'print4@b.example');
    expect((await as(app, otherActor).get(`/api/v1/documents/${doc.id}/printable`)).status).toBe(404);
  });
});
