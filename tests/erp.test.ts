import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { ErpSystem } from '../src/models/index.js';
import { apiKeyHash } from '../src/security/hashing.js';
import { startTestDb, type TestDb } from './helpers/testDb.js';
import { testSettings } from './helpers/settings.js';
import { makeCompany, makeUser } from './helpers/people.js';
import { as, signIn } from './helpers/api.js';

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

describe('ERP systems and API keys', () => {
  it('creates a source system and returns its key once; only a keyed hash is stored', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'erp1@a.example' });
    const admin = await signIn(app, 'erp1@a.example');

    const created = await as(app, admin).post('/api/v1/erp-systems', { name: 'SAP-S4-PROD' });
    expect(created.status).toBe(201);
    const key: string = created.body.apiKey;
    expect(key).toMatch(/^ecm_[a-f0-9]{8}_[A-Za-z0-9_-]+$/);
    expect(created.body.erpSystem.keyPrefix).toBe(key.split('_')[1]);

    const listed = await as(app, admin).get('/api/v1/erp-systems');
    expect(JSON.stringify(listed.body)).not.toContain(key);
    expect(listed.body.items[0].name).toBe('SAP-S4-PROD');

    const stored = await ErpSystem.findById(created.body.erpSystem.id).lean();
    expect(stored?.keyHash).toBe(apiKeyHash(key, settings.apiKeyPepper));
    const raw = JSON.stringify(await mongoose.connection.db?.collection('erpSystems').find({}).toArray());
    expect(raw).not.toContain(key);
  });

  it('rotating the key replaces the stored hash', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'erp2@a.example' });
    const admin = await signIn(app, 'erp2@a.example');
    const created = await as(app, admin).post('/api/v1/erp-systems', { name: 'ORACLE-EBS' });
    const id = created.body.erpSystem.id as string;
    const oldKey = created.body.apiKey as string;

    const rotated = await as(app, admin).post(`/api/v1/erp-systems/${id}/rotate-key`);
    expect(rotated.status).toBe(200);
    expect(rotated.body.apiKey).not.toBe(oldKey);
    const stored = await ErpSystem.findById(id).lean();
    expect(stored?.keyHash).toBe(apiKeyHash(rotated.body.apiKey, settings.apiKeyPepper));
    expect(stored?.keyHash).not.toBe(apiKeyHash(oldKey, settings.apiKeyPepper));
  });

  it('a revoked system cannot be rotated (409); revoking is recorded', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'erp3@a.example' });
    const admin = await signIn(app, 'erp3@a.example');
    const created = await as(app, admin).post('/api/v1/erp-systems', { name: 'DYN-365' });
    const id = created.body.erpSystem.id as string;
    expect((await as(app, admin).post(`/api/v1/erp-systems/${id}/revoke`)).body.status).toBe('revoked');
    expect((await as(app, admin).post(`/api/v1/erp-systems/${id}/rotate-key`)).status).toBe(409);
  });

  it('the same name twice in one company is refused (409)', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'erp4@a.example' });
    const admin = await signIn(app, 'erp4@a.example');
    await as(app, admin).post('/api/v1/erp-systems', { name: 'SAP-S4-QA' });
    expect((await as(app, admin).post('/api/v1/erp-systems', { name: 'SAP-S4-QA' })).status).toBe(409);
  });

  it('a controller cannot manage ERP systems (403); another company is invisible (404)', async () => {
    const companyA = await makeCompany();
    const companyB = await makeCompany();
    await makeUser(settings, { role: 'controller', companyId: companyA._id, email: 'ctl5@a.example' });
    await makeUser(settings, { role: 'admin', companyId: companyA._id, email: 'adm5@a.example' });
    await makeUser(settings, { role: 'admin', companyId: companyB._id, email: 'adm5b@b.example' });
    const controller = await signIn(app, 'ctl5@a.example');
    expect((await as(app, controller).get('/api/v1/erp-systems')).status).toBe(403);

    const adminB = await signIn(app, 'adm5b@b.example');
    const sys = await as(app, adminB).post('/api/v1/erp-systems', { name: 'B-SYSTEM' });
    const adminA = await signIn(app, 'adm5@a.example');
    const id = sys.body.erpSystem.id as string;
    expect((await as(app, adminA).patch(`/api/v1/erp-systems/${id}`, { name: 'HIJACK' })).status).toBe(404);
    expect((await as(app, adminA).post(`/api/v1/erp-systems/${id}/rotate-key`)).status).toBe(404);
    expect((await as(app, adminA).get('/api/v1/erp-systems')).body.items).toEqual([]);
  });

  it('a superadmin must pick a company to create a system (400)', async () => {
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root@erp.example' });
    const sa = await signIn(app, 'root@erp.example');
    expect((await as(app, sa).post('/api/v1/erp-systems', { name: 'NO-COMPANY' })).status).toBe(400);
  });
});
