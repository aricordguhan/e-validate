import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { Company, Document } from '../src/models/index.js';
import { startTestDb, type TestDb } from './helpers/testDb.js';
import { testSettings } from './helpers/settings.js';
import { makeCompany, makeUser } from './helpers/people.js';
import { as, signIn } from './helpers/api.js';
import { rawPost } from './helpers/raw.js';
import request from 'supertest';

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

function erpInvoice(docNumber: string, extra: Record<string, unknown> = {}) {
  return {
    docType: 'invoice',
    docNumber,
    issueDate: '2026-12-01',
    seller: { name: 'Seller LLC', trn: '100000000000001', endpointId: '0235:1000000001' },
    buyer: { name: 'Buyer LLC', trn: '100000000000011' },
    lines: [{ description: 'Service', quantity: 1, unitPrice: 100, vatCategory: 'S', vatRate: 5 }],
    ...extra,
  };
}

// An admin creates an ERP system; the key comes back once.
async function erpSystem(name: string) {
  const company = await makeCompany();
  await makeUser(settings, { role: 'admin', companyId: company._id, email: `adm-${name}@erp.example` });
  const admin = await signIn(app, `adm-${name}@erp.example`);
  const created = await as(app, admin).post('/api/v1/erp-systems', { name });
  return { company, admin, id: created.body.erpSystem.id as string, key: created.body.apiKey as string };
}

describe('ERP API key', () => {
  it('refuses a request without a key, or with a wrong key (401)', async () => {
    const sys = await erpSystem('SAP-A');
    expect((await rawPost(app, null, '/api/v1/documents', '{}', 'application/json')).status).toBe(401);
    const wrong = await rawPost(
      app,
      null,
      '/api/v1/documents',
      JSON.stringify(erpInvoice('X')),
      'application/json',
      {
        'X-API-Key': `${sys.key.slice(0, -3)}zzz`,
      },
    );
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('api_key_invalid');
  });

  it('a revoked system answers 401 at once', async () => {
    const sys = await erpSystem('SAP-B');
    await as(app, sys.admin).post(`/api/v1/erp-systems/${sys.id}/revoke`);
    const res = await rawPost(
      app,
      null,
      '/api/v1/documents',
      JSON.stringify(erpInvoice('R-1')),
      'application/json',
      {
        'X-API-Key': sys.key,
      },
    );
    expect(res.status).toBe(401);
  });

  it('a key of a suspended company answers 401', async () => {
    const sys = await erpSystem('SAP-C');
    await Company.updateOne({ _id: sys.company._id }, { status: 'suspended' });
    const res = await rawPost(
      app,
      null,
      '/api/v1/documents',
      JSON.stringify(erpInvoice('S-1')),
      'application/json',
      {
        'X-API-Key': sys.key,
      },
    );
    expect(res.status).toBe(401);
  });
});

describe('ERP intake', () => {
  it('accepts one invoice, an array and {documents}; each gets an id and a UUID', async () => {
    const sys = await erpSystem('SAP-D');
    const one = await rawPost(
      app,
      null,
      '/api/v1/documents',
      JSON.stringify(erpInvoice('E-1')),
      'application/json',
      { 'X-API-Key': sys.key },
    );
    expect(one.status).toBe(200);
    expect(one.body.results[0]).toMatchObject({ docNumber: 'E-1', status: 'READY' });
    expect(one.body.results[0].uuid).toMatch(/^[a-f0-9-]{36}$/);

    const arr = await rawPost(
      app,
      null,
      '/api/v1/documents',
      JSON.stringify([erpInvoice('E-2'), erpInvoice('E-3')]),
      'application/json',
      { 'X-API-Key': sys.key },
    );
    expect(arr.body.results.map((r: { status: string }) => r.status)).toEqual(['READY', 'READY']);

    const wrapped = await rawPost(
      app,
      null,
      '/api/v1/documents',
      JSON.stringify({ documents: [erpInvoice('E-4')] }),
      'application/json',
      { 'X-API-Key': sys.key },
    );
    expect(wrapped.body.results).toHaveLength(1);
  });

  it('owns the documents by the ERP system (ownerType erp), not by a user', async () => {
    const sys = await erpSystem('SAP-E');
    const res = await rawPost(
      app,
      null,
      '/api/v1/documents',
      JSON.stringify(erpInvoice('O-1')),
      'application/json',
      { 'X-API-Key': sys.key },
    );
    const doc = await Document.findById(res.body.results[0].id).lean();
    expect(doc?.ownerType).toBe('erp');
    expect(String(doc?.ownerId)).toBe(sys.id);
    expect(doc?.sourceSystem).toBe('erp:SAP-E');
  });

  it('a re-sent invoice replaces the earlier one until it is submitted, then it is a duplicate', async () => {
    const sys = await erpSystem('SAP-F');
    const headers = { 'X-API-Key': sys.key };
    const first = await rawPost(
      app,
      null,
      '/api/v1/documents',
      JSON.stringify(erpInvoice('RS-1')),
      'application/json',
      headers,
    );
    const again = await rawPost(
      app,
      null,
      '/api/v1/documents',
      JSON.stringify(erpInvoice('RS-1')),
      'application/json',
      headers,
    );
    expect(again.body.results[0]).toMatchObject({ id: first.body.results[0].id, status: 'READY' });

    await Document.updateOne({ _id: first.body.results[0].id }, { $set: { status: 'SUBMITTED' } });
    const blocked = await rawPost(
      app,
      null,
      '/api/v1/documents',
      JSON.stringify(erpInvoice('RS-1')),
      'application/json',
      headers,
    );
    expect(blocked.body.results[0]).toMatchObject({ id: null, status: 'DUPLICATE' });
  });

  it('refuses more than 100 invoices in one request (400)', async () => {
    const sys = await erpSystem('SAP-G');
    const many = Array.from({ length: 101 }, (_, i) => erpInvoice(`M-${i}`));
    const res = await rawPost(app, null, '/api/v1/documents', JSON.stringify(many), 'application/json', {
      'X-API-Key': sys.key,
    });
    expect(res.status).toBe(400);
  });

  it('accepts UBL XML sent as application/xml', async () => {
    const sys = await erpSystem('SAP-H');
    const xml = `<?xml version="1.0"?><Invoice xmlns:cbc="c" xmlns:cac="a"><cbc:ID>XML-E1</cbc:ID><cbc:IssueDate>2026-12-01</cbc:IssueDate>
      <cac:AccountingSupplierParty><cac:Party><cac:PartyName><cbc:Name>S</cbc:Name></cac:PartyName><cbc:EndpointID schemeID="0235">1000000001</cbc:EndpointID><cac:PartyTaxScheme><cbc:CompanyID>100000000000001</cbc:CompanyID></cac:PartyTaxScheme></cac:Party></cac:AccountingSupplierParty>
      <cac:AccountingCustomerParty><cac:Party><cac:PartyName><cbc:Name>B</cbc:Name></cac:PartyName></cac:Party></cac:AccountingCustomerParty>
      <cac:InvoiceLine><cbc:ID>1</cbc:ID><cbc:InvoicedQuantity unitCode="EA">1</cbc:InvoicedQuantity><cac:Item><cbc:Name>W</cbc:Name><cac:ClassifiedTaxCategory><cbc:ID>S</cbc:ID><cbc:Percent>5</cbc:Percent></cac:ClassifiedTaxCategory></cac:Item><cac:Price><cbc:PriceAmount>10</cbc:PriceAmount></cac:Price></cac:InvoiceLine></Invoice>`;
    const res = await rawPost(app, null, '/api/v1/documents', xml, 'application/xml', {
      'X-API-Key': sys.key,
    });
    expect(res.status).toBe(200);
    expect(res.body.results[0]).toMatchObject({ docNumber: 'XML-E1', status: 'READY' });
  });

  it('refuses another content type (415) and a body that is not JSON (400)', async () => {
    const sys = await erpSystem('SAP-I');
    expect(
      (await rawPost(app, null, '/api/v1/documents', 'a=b', 'text/plain', { 'X-API-Key': sys.key })).status,
    ).toBe(415);
    expect(
      (await rawPost(app, null, '/api/v1/documents', '{bad', 'application/json', { 'X-API-Key': sys.key }))
        .status,
    ).toBe(400);
  });

  it('a companyId in the ERP body is refused per invoice; the company is always the key owner', async () => {
    const sys = await erpSystem('SAP-J');
    const other = await makeCompany();
    const body = [erpInvoice('CID-1', { companyId: String(other._id) })];
    const res = await rawPost(app, null, '/api/v1/documents', JSON.stringify(body), 'application/json', {
      'X-API-Key': sys.key,
    });
    expect(res.body.results[0].status).toBe('VALIDATION_FAILED');
    expect(await Document.countDocuments({ companyId: other._id })).toBe(0);
  });
});

describe('ERP status poll', () => {
  it('returns the status of its own document by UUID; another system gets 404', async () => {
    const mine = await erpSystem('SAP-K');
    const theirs = await erpSystem('SAP-L');
    const res = await rawPost(
      app,
      null,
      '/api/v1/documents',
      JSON.stringify(erpInvoice('POLL-1')),
      'application/json',
      { 'X-API-Key': mine.key },
    );
    const uuid = res.body.results[0].uuid as string;

    const poll = await request(app)
      .get(`/api/v1/documents/by-uuid/${uuid}/status`)
      .set('X-API-Key', mine.key);
    expect(poll.status).toBe(200);
    expect(poll.body).toMatchObject({
      uuid,
      status: 'READY',
      delivery: 'pending',
      tdd: 'pending',
      ftaVerdict: null,
    });

    const foreign = await request(app)
      .get(`/api/v1/documents/by-uuid/${uuid}/status`)
      .set('X-API-Key', theirs.key);
    expect(foreign.status).toBe(404);
  });
});
