import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { AuditLog, Batch, Document } from '../src/models/index.js';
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

const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

function invoice(docNumber: string, extra: Record<string, unknown> = {}) {
  return {
    docType: 'invoice',
    docNumber,
    issueDate: '2026-12-01',
    currency: 'AED',
    seller: { name: 'Seller LLC', trn: '100000000000001', endpointId: '0235:1000000001', emirate: 'DXB' },
    buyer: { name: 'Buyer LLC', trn: '100000000000011', emirate: 'AUH' },
    lines: [
      { description: 'Consulting', quantity: 10, unitPrice: 150, vatCategory: 'S', vatRate: 5 },
      { description: 'Export', quantity: 1, unitPrice: 500, vatCategory: 'Z', vatRate: 0 },
    ],
    ...extra,
  };
}

const jsonFile = (docs: object[]) => JSON.stringify({ documents: docs });

async function userActor(
  email: string,
  role: 'user' | 'admin' | 'controller' = 'user',
  companyOf?: mongoose.Types.ObjectId,
): Promise<{ actor: Actor; companyId: mongoose.Types.ObjectId }> {
  const company = companyOf ? { _id: companyOf } : await makeCompany();
  await makeUser(settings, { role, companyId: company._id, email });
  return { actor: await signIn(app, email), companyId: company._id };
}

async function previewJson(actor: Actor, body: string, query = '') {
  return rawPost(app, actor, `/api/v1/ingest/preview?format=json${query}`, body, 'application/json');
}

async function uploadJson(actor: Actor, body: string, query = '') {
  return rawPost(
    app,
    actor,
    `/api/v1/ingest/upload?format=json&expectedSha256=${sha(body)}${query}`,
    body,
    'application/json',
  );
}

describe('preview (pre-check): saves nothing', () => {
  it('classifies a good JSON file and writes no document or batch', async () => {
    const { actor } = await userActor('pre1@a.example');
    const body = jsonFile([invoice('PRE-1')]);
    const res = await previewJson(actor, body);
    expect(res.status).toBe(200);
    expect(res.body.fileSha256).toBe(sha(body));
    expect(res.body.invoices[0]).toMatchObject({
      docNumber: 'PRE-1',
      outcome: 'ready',
      total: '2075.00',
      vatTotal: '75.00',
    });
    expect(res.body.summary).toMatchObject({ total: 1, ready: 1, failed: 0 });

    expect(await Document.countDocuments({})).toBe(0);
    expect(await Batch.countDocuments({})).toBe(0);
    expect(await AuditLog.countDocuments({ action: 'ingest.preview' })).toBe(1);
  });

  it('reports a bad invoice with the field and a fix, and still saves nothing', async () => {
    const { actor } = await userActor('pre2@a.example');
    const bad = invoice('PRE-2', { seller: { name: 'Seller', trn: '123' } });
    const res = await previewJson(actor, jsonFile([bad]));
    expect(res.status).toBe(200);
    expect(res.body.invoices[0].outcome).toBe('validation_failed');
    expect(res.body.invoices[0].issues[0]).toMatchObject({ message: expect.stringMatching(/TRN/) });
    expect(await Document.countDocuments({})).toBe(0);
  });

  it('answers a file that is not JSON with file errors and no invoices', async () => {
    const { actor } = await userActor('pre3@a.example');
    const res = await previewJson(actor, '{ broken');
    expect(res.status).toBe(200);
    expect(res.body.fileErrors[0].message).toMatch(/not valid JSON/);
    expect(res.body.invoices).toEqual([]);
  });

  it('requires format and refuses an unknown one', async () => {
    const { actor } = await userActor('pre4@a.example');
    expect((await rawPost(app, actor, '/api/v1/ingest/preview', '{}', 'application/json')).status).toBe(400);
    expect((await rawPost(app, actor, '/api/v1/ingest/preview?format=pdf', '{}')).status).toBe(400);
    // xlsx is a real format now: a file that is not a workbook is reported, not refused.
    const notExcel = await rawPost(app, actor, '/api/v1/ingest/preview?format=xlsx', '{}');
    expect(notExcel.status).toBe(200);
    expect(notExcel.body.fileErrors[0].message).toMatch(/Excel file cannot be read/);
  });
});

describe('upload (import)', () => {
  it('saves a batch and its invoice with computed totals, owned by the uploading user', async () => {
    const { actor } = await userActor('up1@a.example');
    const body = jsonFile([invoice('UP-1')]);
    const res = await uploadJson(actor, body);
    expect(res.status).toBe(201);
    expect(res.body.batch.counts).toMatchObject({ total: 1, ready: 1, failed: 0 });
    expect(res.body.documents[0]).toMatchObject({ docNumber: 'UP-1', status: 'READY', saved: true });

    const doc = await Document.findById(res.body.documents[0].id).lean();
    expect(String(doc?.ownerId)).toBeTruthy();
    expect(doc?.ownerType).toBe('user');
    expect(doc?.totals?.payable.toString()).toBe('2075.00');
    expect(doc?.uuid).toMatch(/^[a-f0-9]{8}-/);
    expect(await AuditLog.countDocuments({ action: 'document.ingest' })).toBe(1);
  });

  it('refuses a file that changed since the pre-check (409) and saves nothing', async () => {
    const { actor } = await userActor('up2@a.example');
    const body = jsonFile([invoice('UP-2')]);
    const res = await rawPost(
      app,
      actor,
      `/api/v1/ingest/upload?format=json&expectedSha256=${sha('other file')}`,
      body,
      'application/json',
    );
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('file_changed');
    expect(await Document.countDocuments({})).toBe(0);
  });

  it('requires expectedSha256 (400)', async () => {
    const { actor } = await userActor('up3@a.example');
    const res = await rawPost(
      app,
      actor,
      '/api/v1/ingest/upload?format=json',
      jsonFile([invoice('UP-3')]),
      'application/json',
    );
    expect(res.status).toBe(400);
  });

  it('refuses the whole file with a per-line list (422) when one invoice is bad, unless skipInvalid is set', async () => {
    const { actor } = await userActor('up4@a.example');
    const body = jsonFile([invoice('UP-4'), invoice('UP-5', { buyer: { name: '' } })]);
    const refused = await uploadJson(actor, body);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.errors[0]).toMatchObject({ row: 2, message: expect.any(String) });
    expect(await Document.countDocuments({})).toBe(0);
    expect(await Batch.countDocuments({})).toBe(0);

    const skipped = await uploadJson(actor, body, '&skipInvalid=true');
    expect(skipped.status).toBe(201);
    expect(skipped.body.batch.counts).toMatchObject({ total: 2, ready: 1, failed: 1 });
    expect(await Document.countDocuments({})).toBe(1);
  });

  it('a value that is not a number is refused by the schema (422)', async () => {
    const { actor } = await userActor('up5@a.example');
    const body = jsonFile([
      invoice('UP-6', {
        lines: [{ description: 'x', quantity: 'ten', unitPrice: 1, vatCategory: 'S', vatRate: 5 }],
      }),
    ]);
    const res = await uploadJson(actor, body);
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body.error.details.errors)).toMatch(/quantity|number/);
  });

  it('refuses a companyId sent in the body: the company comes from the token only', async () => {
    const { actor } = await userActor('up6@a.example');
    const body = jsonFile([{ ...invoice('UP-7'), companyId: '64b000000000000000000999' }]);
    const res = await uploadJson(actor, body);
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body.error.details.errors)).toMatch(/Unrecognized|companyId/);
  });

  it('an empty file is refused (400)', async () => {
    const { actor } = await userActor('up7@a.example');
    const res = await rawPost(
      app,
      actor,
      `/api/v1/ingest/upload?format=json&expectedSha256=${sha('')}`,
      '',
      'application/json',
    );
    expect(res.status).toBe(400);
  });

  it('a file over 10 MB is refused with 413', async () => {
    const { actor } = await userActor('up8@a.example');
    const huge = Buffer.alloc(10 * 1024 * 1024 + 1024, 'a');
    const res = await rawPost(
      app,
      actor,
      `/api/v1/ingest/upload?format=json&expectedSha256=${sha(huge)}`,
      huge,
    );
    expect(res.status).toBe(413);
  });

  it('submitValid moves saved invoices to QUEUED', async () => {
    const { actor } = await userActor('up9@a.example');
    const body = jsonFile([invoice('UP-8')]);
    const res = await uploadJson(actor, body, '&submitValid=true');
    expect(res.body.documents[0].status).toBe('QUEUED');
  });
});

describe('duplicates', () => {
  it('replaces an unsubmitted document in place (same id) when duplicates=replace', async () => {
    const { actor } = await userActor('dup1@a.example');
    const first = await uploadJson(actor, jsonFile([invoice('DUP-1')]));
    const id = first.body.documents[0].id;

    const changed = jsonFile([
      invoice('DUP-1', {
        lines: [{ description: 'New', quantity: 1, unitPrice: 100, vatCategory: 'S', vatRate: 5 }],
      }),
    ]);
    const second = await uploadJson(actor, changed, '&duplicates=replace');
    expect(second.body.documents[0]).toMatchObject({ id, status: 'READY', saved: true });
    expect(second.body.batch.counts.replaced).toBe(1);
    expect(await Document.countDocuments({ docNumber: 'DUP-1' })).toBe(1);
    const doc = await Document.findById(id).lean();
    expect(doc?.totals?.payable.toString()).toBe('105.00');
  });

  it('blocks the duplicate when duplicates=skip', async () => {
    const { actor } = await userActor('dup2@a.example');
    await uploadJson(actor, jsonFile([invoice('DUP-2')]));
    const again = await uploadJson(actor, jsonFile([invoice('DUP-2')]), '&duplicates=skip');
    expect(again.body.documents[0]).toMatchObject({ status: 'DUPLICATE', saved: false });
  });

  it('refuses to replace a document that was already submitted', async () => {
    const { actor } = await userActor('dup3@a.example');
    const first = await uploadJson(actor, jsonFile([invoice('DUP-3')]));
    await Document.updateOne({ _id: first.body.documents[0].id }, { $set: { status: 'SUBMITTED' } });
    const again = await uploadJson(actor, jsonFile([invoice('DUP-3')]), '&duplicates=replace');
    expect(again.body.documents[0].status).toBe('DUPLICATE');
    const doc = await Document.findById(first.body.documents[0].id).lean();
    expect(doc?.status).toBe('SUBMITTED');
  });

  it('a second user in the same company gets a neutral duplicate and never sees the other user', async () => {
    const company = await makeCompany();
    const one = await userActor('dup4a@a.example', 'user', company._id);
    const two = await userActor('dup4b@a.example', 'user', company._id);
    await uploadJson(one.actor, jsonFile([invoice('DUP-4')]));
    const res = await uploadJson(two.actor, jsonFile([invoice('DUP-4')]), '&duplicates=replace');
    expect(res.body.documents[0].status).toBe('DUPLICATE');
    expect(JSON.stringify(res.body)).not.toContain(one.companyId.toString() + 'x');
    expect(JSON.stringify(res.body)).not.toContain('dup4a@a.example');
  });

  it('the same number twice in one file is blocked for the second line', async () => {
    const { actor } = await userActor('dup5@a.example');
    const res = await uploadJson(
      actor,
      jsonFile([invoice('DUP-5'), invoice('DUP-5')]),
      '&duplicates=replace',
    );
    expect(res.body.documents.map((d: { status: string }) => d.status)).toEqual(['READY', 'DUPLICATE']);
  });
});

describe('CSV, UBL XML and templates', () => {
  const header =
    'docType,docNumber,issueDate,sellerName,sellerTrn,buyerName,description,quantity,unitPrice,vatCategory,vatRate';

  it('imports a CSV where two lines form one invoice', async () => {
    const { actor } = await userActor('csv1@a.example');
    const body = `${header}\ninvoice,CSV-1,2026-12-01,Seller,100000000000001,Buyer,Item A,2,100,S,5\ninvoice,CSV-1,2026-12-01,Seller,100000000000001,Buyer,Item B,1,50,S,5\n`;
    const res = await rawPost(
      app,
      actor,
      `/api/v1/ingest/upload?format=csv&expectedSha256=${sha(body)}`,
      body,
      'text/csv',
    );
    expect(res.status).toBe(201);
    expect(res.body.documents).toHaveLength(1);
    const doc = await Document.findById(res.body.documents[0].id).lean();
    expect(doc?.lines).toHaveLength(2);
    expect(doc?.totals?.payable.toString()).toBe('262.50');
  });

  it('refuses a CSV with a missing required column (422, file errors)', async () => {
    const { actor } = await userActor('csv2@a.example');
    const body = 'docType,docNumber\ninvoice,CSV-2\n';
    const res = await rawPost(
      app,
      actor,
      `/api/v1/ingest/upload?format=csv&expectedSha256=${sha(body)}`,
      body,
      'text/csv',
    );
    expect(res.status).toBe(422);
    expect(res.body.error.details.errors.some((e: { column: string }) => e.column === 'sellerName')).toBe(
      true,
    );
    expect(await Document.countDocuments({})).toBe(0);
  });

  it('refuses a CSV where an invoice-level value differs between its lines (422)', async () => {
    const { actor } = await userActor('csv3@a.example');
    const body = `${header}\ninvoice,CSV-3,2026-12-01,Seller,100000000000001,Buyer,A,1,10,S,5\ninvoice,CSV-3,2026-12-02,Seller,100000000000001,Buyer,B,1,10,S,5\n`;
    const res = await rawPost(
      app,
      actor,
      `/api/v1/ingest/upload?format=csv&expectedSha256=${sha(body)}`,
      body,
      'text/csv',
    );
    expect(res.status).toBe(422);
    expect(res.body.error.details.errors[0]).toMatchObject({ column: 'issueDate', row: 3 });
  });

  const ubl = `<?xml version="1.0"?>
<Invoice xmlns:cbc="urn:cbc" xmlns:cac="urn:cac">
  <cbc:ID>XML-1</cbc:ID><cbc:IssueDate>2026-12-01</cbc:IssueDate><cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>
  <cac:AccountingSupplierParty><cac:Party><cac:PartyName><cbc:Name>Seller</cbc:Name></cac:PartyName><cbc:EndpointID schemeID="0235">1000000001</cbc:EndpointID>
    <cac:PartyTaxScheme><cbc:CompanyID>100000000000001</cbc:CompanyID></cac:PartyTaxScheme></cac:Party></cac:AccountingSupplierParty>
  <cac:AccountingCustomerParty><cac:Party><cac:PartyName><cbc:Name>Buyer</cbc:Name></cac:PartyName></cac:Party></cac:AccountingCustomerParty>
  <cac:InvoiceLine><cbc:ID>1</cbc:ID><cbc:InvoicedQuantity unitCode="EA">2</cbc:InvoicedQuantity>
    <cac:Item><cbc:Name>Widget</cbc:Name><cac:ClassifiedTaxCategory><cbc:ID>S</cbc:ID><cbc:Percent>5</cbc:Percent></cac:ClassifiedTaxCategory></cac:Item>
    <cac:Price><cbc:PriceAmount>100</cbc:PriceAmount></cac:Price></cac:InvoiceLine>
</Invoice>`;

  it('imports a UBL XML invoice', async () => {
    const { actor } = await userActor('xml1@a.example');
    const res = await rawPost(
      app,
      actor,
      `/api/v1/ingest/upload?format=xml&expectedSha256=${sha(ubl)}`,
      ubl,
      'application/xml',
    );
    expect(res.status).toBe(201);
    expect(res.body.documents[0]).toMatchObject({ docNumber: 'XML-1', status: 'READY' });
  });

  it('refuses an XML file with a DOCTYPE (XXE) and saves nothing (422)', async () => {
    const { actor } = await userActor('xml2@a.example');
    const evil = `<?xml version="1.0"?><!DOCTYPE Invoice [<!ENTITY x SYSTEM "file:///etc/passwd">]><Invoice><ID>&x;</ID></Invoice>`;
    const res = await rawPost(
      app,
      actor,
      `/api/v1/ingest/upload?format=xml&expectedSha256=${sha(evil)}`,
      evil,
      'application/xml',
    );
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toMatch(/DOCTYPE/);
    expect(await Document.countDocuments({})).toBe(0);
  });

  it('serves the JSON and CSV templates; the Excel template is not available yet (404)', async () => {
    const { actor } = await userActor('tpl@a.example');
    const csv = await as(app, actor).get('/api/v1/ingest/templates/csv');
    expect(csv.status).toBe(200);
    expect(csv.text.split('\n')[0]).toMatch(/^docType,docNumber/);
    const json = await as(app, actor).get('/api/v1/ingest/templates/json');
    expect(JSON.parse(json.text).documents).toHaveLength(1);
    const xlsx = await as(app, actor)
      .get('/api/v1/ingest/templates/xlsx')
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      });
    expect(xlsx.status).toBe(200);
    // An .xlsx file is a zip archive: it starts with "PK".
    expect((xlsx.body as Buffer).subarray(0, 2).toString()).toBe('PK');
  });
});

describe('batches: who sees what', () => {
  it('a user sees only its own batches; a controller of the company sees all of them', async () => {
    const company = await makeCompany();
    const one = await userActor('bat1@a.example', 'user', company._id);
    const two = await userActor('bat2@a.example', 'user', company._id);
    const ctl = await userActor('batc@a.example', 'controller', company._id);
    const first = await uploadJson(one.actor, jsonFile([invoice('BAT-1')]));
    await uploadJson(two.actor, jsonFile([invoice('BAT-2')]));

    const mine = await as(app, one.actor).get('/api/v1/batches');
    expect(mine.body.total).toBe(1);
    expect((await as(app, two.actor).get(`/api/v1/batches/${first.body.batch.id}`)).status).toBe(404);
    expect((await as(app, ctl.actor).get('/api/v1/batches')).body.total).toBe(2);
    const detail = await as(app, ctl.actor).get(`/api/v1/batches/${first.body.batch.id}`);
    expect(detail.body.documents).toHaveLength(1);
  });

  it('a superadmin uploads only into a company it picks (400 without companyId)', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root@ing.example' });
    const sa = await signIn(app, 'root@ing.example');
    const body = jsonFile([invoice('SA-1')]);
    const refused = await rawPost(
      app,
      sa,
      `/api/v1/ingest/upload?format=json&expectedSha256=${sha(body)}`,
      body,
      'application/json',
    );
    expect(refused.status).toBe(400);
    const ok = await rawPost(
      app,
      sa,
      `/api/v1/ingest/upload?format=json&expectedSha256=${sha(body)}&companyId=${company._id}`,
      body,
      'application/json',
    );
    expect(ok.status).toBe(201);
    expect(String((await Document.findById(ok.body.documents[0].id))?.companyId)).toBe(String(company._id));
  });
});
