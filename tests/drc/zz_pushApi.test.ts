// The DRC push endpoint end to end (HTTP, token and systemid, storage, mapping, replies), the push log, and isolation.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '../../zz/shim.js';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/utils/logger.js';
import { Company, Document, DrcPush, IncomingDocument } from '../../src/models/index.js';
import { buildPintAeXml } from '../../src/drc/pintAe.js';
import { startTestDb, type TestDb } from '../helpers/testDb.js';
import { testSettings } from '../helpers/settings.js';
import { makeUser } from '../helpers/people.js';
import { as, signIn, type Actor } from '../helpers/api.js';
import { rawPost } from '../helpers/raw.js';
import {
  buildPush,
  fixture,
  makeDrcCompany,
  PUSH_TOKEN,
  sampleInvoice,
  SEND_SYSTEM,
  testDrcRuntime,
  TICKET,
} from '../helpers/drc.js';
import type { DrcRuntime } from '../../src/drc/runtime.js';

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
  return res.body.documents[0] as { id: string; status: string };
}

// Two companies (A is the one the fixtures are sent for), an admin and a user of A, an admin of B, a superadmin.
async function world() {
  const a = await makeDrcCompany({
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
  const admin = `pa${people}@p.example`;
  await makeUser(settings, { role: 'admin', companyId: a._id, email: admin });
  await makeUser(settings, { role: 'user', companyId: a._id, email: `pu${people}@p.example` });
  await makeUser(settings, { role: 'admin', companyId: b._id, email: `pb${people}@p.example` });
  await makeUser(settings, { role: 'superadmin', companyId: null, email: `ps${people}@p.example` });
  return {
    a,
    b,
    adminA: await signIn(app, admin),
    userA: await signIn(app, `pu${people}@p.example`),
    adminB: await signIn(app, `pb${people}@p.example`),
    superadmin: await signIn(app, `ps${people}@p.example`),
  };
}

// A document of company A that has been sent: the ticket the fixtures refer to is on it.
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

const push = (body: string, options: { token?: string; systemId?: string } = {}) =>
  request(app)
    .post(`/api/v1/drc/push/${options.token ?? PUSH_TOKEN}`)
    .set('Content-Type', 'text/xml; charset=utf-8')
    .set('systemid', options.systemId ?? SEND_SYSTEM)
    .send(body);

describe('the push is accepted only with the token and the systemid', () => {
  it('a wrong token gets 401 and nothing is stored', async () => {
    await world();
    const res = await push(fixture('anon-push-36-delivery-receipt.xml'), { token: 'wrong-token' });
    expect(res.status).toBe(401);
    expect(await DrcPush.countDocuments()).toBe(0);
  });

  it('a systemid that is not allowed gets 401 and nothing is stored', async () => {
    await world();
    const res = await push(fixture('anon-push-36-delivery-receipt.xml'), { systemId: 'OTHER' });
    expect(res.status).toBe(401);
    expect(await DrcPush.countDocuments()).toBe(0);
  });

  it('with no push token configured every push is refused', async () => {
    await world();
    const closed: DrcRuntime = testDrcRuntime({ pushToken: '' });
    const other = createApp({ logger: createLogger('silent'), settings, drc: closed });
    const res = await request(other)
      .post(`/api/v1/drc/push/${PUSH_TOKEN}`)
      .set('systemid', SEND_SYSTEM)
      .set('Content-Type', 'text/xml')
      .send(fixture('anon-push-36-delivery-receipt.xml'));
    expect(res.status).toBe(401);
  });
});

describe('the mapping of each push kind', () => {
  it('a delivery receipt marks the document delivered and returns the exact SAP reply', async () => {
    const { a, adminA } = await world();
    const id = await sentDocument(adminA, 'DEMO-INV-0016');
    const res = await push(fixture('anon-push-36-delivery-receipt.xml'));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/xml; charset=UTF-8');
    expect(res.text).toBe(
      '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><n0:DcpPushServiceResponse xmlns:n0="urn:sap-com:document:sap:soap:functions:mc-style"><ExternalResponse></ExternalResponse><Message><Code></Code><Description></Description></Message><Status>SUCCESS</Status></n0:DcpPushServiceResponse></soap:Body></soap:Envelope>',
    );
    const doc = await Document.findById(id).lean();
    expect(doc?.delivery?.status).toBe('delivered');
    expect(doc?.status).toBe('SUBMITTED');
    const stored = await DrcPush.findOne({ companyId: a._id }).lean();
    expect(stored?.kind).toBe('delivery');
    expect(stored?.processing?.status).toBe('processed');
  });

  it('the same body again is a duplicate: SUCCESS, stored once', async () => {
    const { adminA } = await world();
    await sentDocument(adminA, 'DEMO-INV-0016');
    const body = fixture('anon-push-36-delivery-receipt.xml');
    await push(body);
    const again = await push(body);
    expect(again.status).toBe(200);
    expect(again.text).toContain('<Status>SUCCESS</Status>');
    expect(await DrcPush.countDocuments({ sha256: sha(body) })).toBe(1);
  });

  it('a TDD receipt from the FTA marks the tax data document as sent', async () => {
    const { adminA } = await world();
    const id = await sentDocument(adminA, 'DEMO-INV-0016');
    await push(fixture('anon-push-37-tdd-receipt.xml'));
    expect((await Document.findById(id).lean())?.tdd?.status).toBe('sent');
  });

  it('the buyer access point confirmation (AP) is recorded; the status does not change', async () => {
    const { adminA } = await world();
    const id = await sentDocument(adminA, 'DEMO-INV-0016');
    await push(fixture('anon-push-39-buyer-mls.xml'));
    const doc = await Document.findById(id).lean();
    expect(doc?.delivery?.status).toBe('delivered');
    expect(doc?.status).toBe('SUBMITTED');
    expect(doc?.ftaVerdict).toBeNull();
  });

  it('an FTA rejection (RE) rejects the document, lists each rule, and locks it (409 on any change)', async () => {
    const { adminA } = await world();
    const id = await sentDocument(adminA, 'DEMO-INV-0016');
    const res = await push(fixture('anon-push-38-fta-mls-rejected.xml'));
    expect(res.text).toContain('<Status>SUCCESS</Status>');
    const doc = await Document.findById(id).lean();
    expect(doc?.status).toBe('REJECTED');
    expect(doc?.ftaVerdict).toBe('RE');
    expect(doc?.lockedAt).toBeTruthy();
    // The seller address warnings come from the upload, not the push: compare the FTA rules only.
    expect(doc?.validation.map((v) => v.ruleId).filter((id) => id.startsWith('FTA-'))).toEqual([
      'FTA-ibr-tdd-58',
      'FTA-ibr-tdd-60',
    ]);

    const edit = await as(app, adminA).patch(`/api/v1/documents/${id}`, { docNumber: 'CHANGED' });
    expect(edit.status).toBe(409);
    expect(edit.body.error.code).toBe('locked');
  });

  it('a later FTA verdict does not change the first one', async () => {
    const { adminA } = await world();
    const id = await sentDocument(adminA, 'DEMO-INV-0016');
    await push(fixture('anon-push-38-fta-mls-rejected.xml'));
    await push(
      buildPush({
        action: 'CREATE',
        documentType: 'MessageLevelResponse',
        documentId: 'DEMO-INV-0016',
        documentName: 'DEMO-INV-0016',
        content: ftaAp(),
        altPartnerId: '0235:1000000001',
      }),
    );
    const doc = await Document.findById(id).lean();
    expect(doc?.ftaVerdict).toBe('RE');
    expect(doc?.status).toBe('REJECTED');
  });

  it('an FTA acceptance (AP) accepts the document and locks it', async () => {
    const { adminA } = await world();
    const id = await sentDocument(adminA, 'DEMO-INV-0016');
    await push(
      buildPush({
        action: 'CREATE',
        documentType: 'MessageLevelResponse',
        documentId: 'DEMO-INV-0016',
        documentName: 'DEMO-INV-0016',
        content: ftaAp(),
        altPartnerId: '0235:1000000001',
      }),
    );
    const doc = await Document.findById(id).lean();
    expect(doc?.status).toBe('ACCEPTED');
    expect(doc?.ftaVerdict).toBe('AP');
    expect(doc?.lockedAt).toBeTruthy();
  });

  it('an error from DRC rejects the document (not after a verdict)', async () => {
    const { adminA } = await world();
    const id = await sentDocument(adminA, 'DEMO-INV-0016');
    await push(
      buildPush({
        action: 'ERROR',
        documentType: 'Error',
        documentId: 'DEMO-INV-0016',
        documentName: TICKET,
        content: '<errors><message>[ibr-27] Wrong amount.</message></errors>',
      }),
    );
    const doc = await Document.findById(id).lean();
    expect(doc?.status).toBe('REJECTED');
    expect(doc?.validation.some((v) => v.ruleId === 'DRC-ibr-27')).toBe(true);
  });

  it('a supplier invoice (CREATE / Invoice) is stored as an incoming document, not submitted', async () => {
    const { a, adminA, userA } = await world();
    const supplier = sampleInvoice({
      docNumber: 'SUP-0001',
      uuid: 'SUP-UUID-0001',
      seller: {
        ...sampleInvoice().seller,
        name: 'Supplier LLC',
        trn: '100000000000005',
        endpointId: '0235:1000000005',
      },
      buyer: {
        ...sampleInvoice().buyer,
        name: 'Seller LLC',
        trn: '100000000000001',
        endpointId: '0235:1000000001',
      },
    });
    const res = await push(
      buildPush({
        action: 'CREATE',
        documentType: 'Invoice',
        documentId: 'SUP-0001',
        documentName: 'SUP-0001',
        content: buildPintAeXml(supplier),
        altPartnerId: '0235:1000000001',
      }),
    );
    expect(res.text).toContain('<Status>SUCCESS</Status>');
    const incoming = await IncomingDocument.find({ companyId: a._id }).lean();
    expect(incoming).toHaveLength(1);
    expect(incoming[0]?.docNumber).toBe('SUP-0001');

    const listed = await as(app, adminA).get('/api/v1/incoming');
    expect(listed.status).toBe(200);
    expect(listed.body.incoming).toHaveLength(1);
    expect((await as(app, userA).get('/api/v1/incoming')).status).toBe(403);
  });

  it('a push for a document the company does not have is stored as unmatched, and still gets SUCCESS', async () => {
    const { a, adminA } = await world();
    const res = await push(fixture('anon-push-36-delivery-receipt.xml'));
    expect(res.text).toContain('<Status>SUCCESS</Status>');
    const stored = await DrcPush.findOne({ companyId: a._id }).lean();
    expect(stored?.processing?.status).toBe('unmatched');
    expect(stored?.documentId).toBeNull();
    expect(adminA).toBeTruthy();
  });

  it('a push for a participant with no company is stored with no company (super admins only)', async () => {
    const { adminA, superadmin } = await world();
    const body = buildPush({
      action: 'SEND',
      documentType: 'Response',
      documentId: 'X-9',
      documentName: 'NOBODY',
      content: '<DeliveryReport><From>C3</From></DeliveryReport>',
      altPartnerId: '0235:1999999999',
    });
    const res = await push(body);
    expect(res.text).toContain('<Status>SUCCESS</Status>');
    expect(await DrcPush.countDocuments({ companyId: null })).toBe(1);
    expect(
      (await as(app, adminA).get('/api/v1/drc/pushes')).body.pushes.some(
        (p: { companyId: unknown }) => p.companyId === null,
      ),
    ).toBe(false);
    const all = await as(app, superadmin).get('/api/v1/drc/pushes');
    expect(all.body.pushes.some((p: { companyId: unknown }) => p.companyId === null)).toBe(true);
  });

  it('a push that is not a DcpPushService message is kept as evidence and answered with FAILURE / ERROR', async () => {
    const { adminA } = await world();
    const evil = `<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><soap:Envelope>&e;</soap:Envelope>`;
    const res = await push(evil);
    expect(res.text).toContain('<Status>FAILURE</Status>');
    expect(res.text).toContain('<Code>ERROR</Code>');
    expect(await DrcPush.countDocuments({ 'processing.status': 'failed' })).toBe(1);
    expect(adminA).toBeTruthy();
  });

  it('a suspended company is refused: FAILURE reply, nothing mapped', async () => {
    const { a, adminA } = await world();
    const id = await sentDocument(adminA, 'DEMO-INV-0016');
    await Company.updateOne({ _id: a._id }, { $set: { suspendedAt: new Date() } });
    const res = await push(fixture('anon-push-36-delivery-receipt.xml'));
    expect(res.text).toContain('<Status>FAILURE</Status>');
    expect((await Document.findById(id).lean())?.delivery?.status).toBe('pending');
  });
});

describe('the push log', () => {
  it('an admin sees the company pushes with the decoded content; another company gets 404', async () => {
    const { adminA, adminB } = await world();
    await sentDocument(adminA, 'DEMO-INV-0016');
    await push(fixture('anon-push-36-delivery-receipt.xml'));
    const list = await as(app, adminA).get('/api/v1/drc/pushes');
    expect(list.status).toBe(200);
    expect(list.body.pushes).toHaveLength(1);
    const id = list.body.pushes[0].id;
    const one = await as(app, adminA).get(`/api/v1/drc/pushes/${id}`);
    expect(one.status).toBe(200);
    expect(one.body.content).toContain('DeliveryReport');
    expect(JSON.stringify(one.body)).not.toContain('rawBody');
    expect((await as(app, adminB).get(`/api/v1/drc/pushes/${id}`)).status).toBe(404);
  });

  it('a user cannot read the push log (403)', async () => {
    const { userA } = await world();
    expect((await as(app, userA).get('/api/v1/drc/pushes')).status).toBe(403);
  });

  it('a super admin can reprocess a stored push; an admin cannot (403)', async () => {
    const { adminA, superadmin } = await world();
    await sentDocument(adminA, 'DEMO-INV-0016');
    await push(fixture('anon-push-36-delivery-receipt.xml'));
    const id = (await DrcPush.findOne().lean())?._id.toString();
    expect((await as(app, adminA).post(`/api/v1/drc/pushes/${id}/reprocess`)).status).toBe(403);
    const res = await as(app, superadmin).post(`/api/v1/drc/pushes/${id}/reprocess`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('processed');
  });
});

// The FTA acceptance message used by several tests (anonymized, written for the tests).
function ftaAp(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<ApplicationResponse xmlns="urn:oasis:names:specification:ubl:schema:xsd:ApplicationResponse-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2">
<cbc:ID>MLS-TEST-0016</cbc:ID>
<cac:SenderParty><cbc:EndpointID schemeID="0242">000773</cbc:EndpointID></cac:SenderParty>
<cac:DocumentResponse><cac:Response><cbc:ResponseCode>AP</cbc:ResponseCode><cbc:Description>Accepted by the FTA</cbc:Description></cac:Response>
<cac:DocumentReference><cbc:ID>TDD-TEST-0001</cbc:ID></cac:DocumentReference></cac:DocumentResponse>
</ApplicationResponse>`;
}
