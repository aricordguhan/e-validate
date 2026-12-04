// Cockpit detail API: edocId (stored, backfilled), totals as text, exact declared-versus-calculated comparison,
// and company scope on the detail.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { Document } from '../src/models/index.js';
import { backfillEdocIds } from '../src/migrations/edocIds.js';
import { compareTotals } from '../src/services/totalsComparison.js';
import { EDOC_ID_PATTERN } from '../src/security/edocId.js';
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
  return { company, actor: await signIn(app, email) };
}

describe('edocId', () => {
  it('is generated on upload, shown in the detail, and different for every document', async () => {
    const { actor } = await setup('edoc1@a.example');
    const first = await uploadOne(actor, invoice('E-1'));
    const second = await uploadOne(actor, invoice('E-2'));
    const a = await as(app, actor).get(`/api/v1/documents/${first.id}`);
    const b = await as(app, actor).get(`/api/v1/documents/${second.id}`);
    expect(a.body.edocId).toMatch(EDOC_ID_PATTERN);
    expect(b.body.edocId).toMatch(EDOC_ID_PATTERN);
    expect(a.body.edocId).not.toBe(b.body.edocId);
    const again = await as(app, actor).get(`/api/v1/documents/${first.id}`);
    expect(again.body.edocId).toBe(a.body.edocId);
  });

  it('the backfill gives a missing edocId to old rows, leaves existing ones alone, and is idempotent', async () => {
    const { actor } = await setup('edoc2@a.example');
    const doc = await uploadOne(actor, invoice('E-OLD'));
    const original = (await Document.findById(doc.id).lean())!.edocId;
    await Document.collection.updateOne({ _id: new Types.ObjectId(doc.id) }, { $unset: { edocId: '' } });

    expect(await backfillEdocIds(Document)).toBe(1);
    const filled = (await Document.findById(doc.id).lean())!.edocId;
    expect(filled).toMatch(EDOC_ID_PATTERN);
    expect(filled).not.toBe(original);

    expect(await backfillEdocIds(Document)).toBe(0);
    expect((await Document.findById(doc.id).lean())!.edocId).toBe(filled);
  });
});

describe('totals in the detail', () => {
  it('are returned as plain decimal text', async () => {
    const { actor } = await setup('tot1@a.example');
    const doc = await uploadOne(actor, invoice('T-1'));
    const res = await as(app, actor).get(`/api/v1/documents/${doc.id}`);
    expect(typeof res.body.totals.taxExclusive).toBe('string');
    expect(Number(res.body.totals.taxExclusive)).toBe(200);
    expect(Number(res.body.totals.vatTotal)).toBe(10);
    expect(Number(res.body.totals.taxInclusive)).toBe(210);
    expect(Number(res.body.totals.payable)).toBe(210);
  });

  it('compare declared against calculated exactly in fils, and say so per amount', async () => {
    const { actor } = await setup('tot2@a.example');
    const doc = await uploadOne(actor, invoice('T-2'));
    const id = new Types.ObjectId(doc.id);
    await Document.collection.updateOne(
      { _id: id },
      {
        $set: {
          declaredTotals: {
            net: Types.Decimal128.fromString('200.00'),
            tax: Types.Decimal128.fromString('10.00'),
            gross: Types.Decimal128.fromString('210.01'),
          },
        },
      },
    );
    const res = await as(app, actor).get(`/api/v1/documents/${doc.id}`);
    const byKey = Object.fromEntries(
      res.body.totalsComparison.map((row: { key: string; match: boolean | null }) => [row.key, row.match]),
    );
    expect(byKey).toEqual({ net: true, tax: true, gross: false, payable: null });
    expect(res.body.declaredTotals.gross).toBe('210.01');
  });
});

describe('compareTotals (pure)', () => {
  const calc = { taxExclusive: '100', vatTotal: '5', taxInclusive: '105', payable: '105' };
  it('matches equal amounts, however they are written', () => {
    const rows = compareTotals({ net: '100.00', tax: '5.0', gross: '105', payable: '105.00' }, calc);
    expect(rows.map((r) => r.match)).toEqual([true, true, true, true]);
  });
  it('does not match a one-fil difference, and does not compare a missing declared amount', () => {
    const rows = compareTotals({ net: '100.01', tax: undefined }, calc);
    expect(rows.find((r) => r.key === 'net')?.match).toBe(false);
    expect(rows.find((r) => r.key === 'tax')?.match).toBeNull();
  });
  it('never matches when the calculated amount is missing', () => {
    const rows = compareTotals({ gross: '105' }, {});
    expect(rows.find((r) => r.key === 'gross')?.match).toBe(false);
  });
});

describe('detail scope', () => {
  it('another company gets 404, not 403', async () => {
    const { actor } = await setup('scope1@a.example');
    const doc = await uploadOne(actor, invoice('S-1'));
    const other = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: other._id, email: 'scope1@b.example' });
    const otherActor = await signIn(app, 'scope1@b.example');
    const res = await as(app, otherActor).get(`/api/v1/documents/${doc.id}`);
    expect(res.status).toBe(404);
  });
});

describe('revalidate', () => {
  it('re-runs the rules: a stored field that became valid clears the issue and the document becomes READY', async () => {
    const { actor } = await setup('rev1@a.example');
    const body = { ...invoice('R-1'), seller: { ...invoice('R-1').seller, trn: '100 000 000 000 001' } };
    const doc = await uploadOne(actor, body);
    const before = await as(app, actor).get(`/api/v1/documents/${doc.id}`);
    expect(before.body.status).toBe('VALIDATION_FAILED');

    const same = await as(app, actor).post(`/api/v1/documents/${doc.id}/revalidate`);
    expect(same.status).toBe(200);
    expect(same.body.status).toBe('VALIDATION_FAILED');

    await Document.updateOne(
      { _id: new Types.ObjectId(doc.id) },
      { $set: { 'seller.trn': '100000000000001' } },
    );
    const fixed = await as(app, actor).post(`/api/v1/documents/${doc.id}/revalidate`);
    expect(fixed.status).toBe(200);
    expect(fixed.body.status).toBe('READY');
    expect(
      fixed.body.validation.find((v: { ruleId: string }) => v.ruleId === 'AE-TRN-SELLER'),
    ).toBeUndefined();
  });

  it('writes a document.revalidate audit entry', async () => {
    const { actor } = await setup('rev2@a.example');
    const doc = await uploadOne(actor, invoice('R-2'));
    await as(app, actor).post(`/api/v1/documents/${doc.id}/revalidate`);
    const { AuditLog } = await import('../src/models/index.js');
    const entry = await AuditLog.findOne({ 'target.id': doc.id, action: 'document.revalidate' }).lean();
    expect(entry).toBeTruthy();
  });

  it('a final (locked) document is refused with 409; a sent one too', async () => {
    const { actor } = await setup('rev3@a.example');
    const doc = await uploadOne(actor, invoice('R-3'));
    await Document.updateOne(
      { _id: new Types.ObjectId(doc.id) },
      { $set: { ftaVerdict: 'AP', lockedAt: new Date(), status: 'ACCEPTED' } },
    );
    const locked = await as(app, actor).post(`/api/v1/documents/${doc.id}/revalidate`);
    expect(locked.status).toBe(409);
    expect(locked.body.error.code).toBe('locked');

    const sent = await uploadOne(actor, invoice('R-4'));
    await Document.updateOne({ _id: new Types.ObjectId(sent.id) }, { $set: { status: 'SUBMITTED' } });
    const submitted = await as(app, actor).post(`/api/v1/documents/${sent.id}/revalidate`);
    expect(submitted.status).toBe(409);
    expect(submitted.body.error.code).toBe('not_editable');
  });

  it('another company gets 404', async () => {
    const { actor } = await setup('rev4@a.example');
    const doc = await uploadOne(actor, invoice('R-5'));
    const other = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: other._id, email: 'rev4@b.example' });
    const res = await as(app, await signIn(app, 'rev4@b.example')).post(
      `/api/v1/documents/${doc.id}/revalidate`,
    );
    expect(res.status).toBe(404);
  });
});
