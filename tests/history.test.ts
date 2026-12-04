// Document history: every status change has its from and to status, the actor is named as the Cockpit shows it,
// and the reason of a discard is kept.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { Company, Document } from '../src/models/index.js';
import { startTestDb, type TestDb } from './helpers/testDb.js';
import { testSettings } from './helpers/settings.js';
import { makeCompany, makeUser } from './helpers/people.js';
import { as, signIn, type Actor } from './helpers/api.js';
import { rawPost } from './helpers/raw.js';
import {
  buildPush,
  fixture,
  ftaAcceptedMls,
  makeDrcCompany,
  PUSH_TOKEN,
  SEND_SYSTEM,
  testDrcRuntime,
  TICKET,
} from './helpers/drc.js';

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

function invoice(docNumber: string, trn = '100000000000001') {
  return {
    docType: 'invoice',
    docNumber,
    issueDate: '2026-12-01',
    seller: { name: 'Seller LLC', trn, endpointId: '0235:1000000001' },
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

async function setup(email: string) {
  const company = await makeCompany();
  await makeUser(settings, { role: 'admin', companyId: company._id, email });
  return signIn(app, email);
}

const push = (body: string) =>
  request(app)
    .post(`/api/v1/drc/push/${PUSH_TOKEN}`)
    .set('Content-Type', 'text/xml; charset=utf-8')
    .set('systemid', SEND_SYSTEM)
    .send(body);

describe('status changes carry their from and to status', () => {
  it('ingest, fix, submit and discard each record the transition and who did it', async () => {
    const actor = await setup('hist1@a.example');
    const doc = await uploadOne(actor, invoice('H-1', '100 000 000 000 001'));
    expect(doc.status).toBe('VALIDATION_FAILED');

    const fixed = await as(app, actor).post(`/api/v1/documents/${doc.id}/fixes/strip-separators`);
    expect(fixed.status).toBe(200);
    const submitted = await as(app, actor).post(`/api/v1/documents/${doc.id}/submit`);
    expect(submitted.status).toBe(202);

    const history = await as(app, actor).get(`/api/v1/documents/${doc.id}/history`);
    expect(history.status).toBe(200);
    const events = history.body.events as {
      action: string;
      fromStatus: string | null;
      toStatus: string | null;
      actor: string;
    }[];
    const ingest = events.find((e) => e.action === 'document.ingest');
    expect(ingest).toMatchObject({ toStatus: 'VALIDATION_FAILED', actor: 'admin' });
    const fix = events.find((e) => e.action === 'document.fix');
    expect(fix).toMatchObject({ fromStatus: 'VALIDATION_FAILED', toStatus: 'READY', actor: 'admin' });
    const sent = events.find((e) => e.action === 'document.submit');
    expect(sent).toMatchObject({ fromStatus: 'READY', toStatus: 'QUEUED' });
  });

  it('a discard keeps the reason and the new status', async () => {
    const actor = await setup('hist2@a.example');
    const doc = await uploadOne(actor, invoice('H-2'));
    const discarded = await as(app, actor)
      .post(`/api/v1/documents/${doc.id}/discard`)
      .send({ reason: 'duplicate of H-1' });
    expect(discarded.status).toBe(200);
    const history = await as(app, actor).get(`/api/v1/documents/${doc.id}/history`);
    const entry = (
      history.body.events as { action: string; reason: string | null; toStatus: string | null }[]
    ).find((e) => e.action === 'document.discard');
    expect(entry).toMatchObject({ toStatus: 'DISCARDED', reason: 'duplicate of H-1' });
  });

  it('SAP DRC messages are named sap-drc; an FTA verdict is named fta and moves the status to ACCEPTED', async () => {
    await makeDrcCompany({
      participant: '0235:1000000001',
      trn: '100000000000001',
      keys: settings.userDataKeys,
    });
    const company = await Company.findOne({ trn: '100000000000001' });
    await makeUser(settings, { role: 'admin', companyId: company!._id, email: 'hist3@a.example' });
    const actor = await signIn(app, 'hist3@a.example');
    const doc = await uploadOne(actor, invoice('DEMO-INV-0016'));
    await Document.updateOne(
      { _id: new Types.ObjectId(doc.id) },
      {
        $set: {
          status: 'SUBMITTED',
          'submission.drcMessageId': TICKET,
          'submission.submittedAt': new Date(),
        },
      },
    );

    await push(fixture('anon-push-36-delivery-receipt.xml'));
    await push(
      buildPush({
        action: 'CREATE',
        documentType: 'MessageLevelResponse',
        documentId: 'DEMO-INV-0016',
        documentName: 'DEMO-INV-0016',
        content: ftaAcceptedMls('DEMO-INV-0016'),
        altPartnerId: '0235:1000000001',
      }),
    );

    const history = await as(app, actor).get(`/api/v1/documents/${doc.id}/history`);
    const events = history.body.events as {
      action: string;
      actor: string;
      fromStatus: string | null;
      toStatus: string | null;
    }[];
    expect(events.find((e) => e.action === 'drc.push.delivery')?.actor).toBe('sap-drc');
    const verdict = events.find((e) => e.action === 'drc.push' && e.toStatus === 'ACCEPTED');
    expect(verdict).toMatchObject({ actor: 'fta', fromStatus: 'SUBMITTED', toStatus: 'ACCEPTED' });
  });

  it('another company gets 404', async () => {
    const actor = await setup('hist4@a.example');
    const doc = await uploadOne(actor, invoice('H-4'));
    const other = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: other._id, email: 'hist4@b.example' });
    const res = await as(app, await signIn(app, 'hist4@b.example')).get(
      `/api/v1/documents/${doc.id}/history`,
    );
    expect(res.status).toBe(404);
  });
});
