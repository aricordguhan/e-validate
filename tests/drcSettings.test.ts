import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { Company } from '../src/models/index.js';
import { decryptValue, type EncryptedValue } from '../src/security/crypto.js';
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

describe('company DRC settings', () => {
  it('stores the client ID and secret encrypted and never returns the secret', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'drc1@a.example' });
    const admin = await signIn(app, 'drc1@a.example');

    const put = await as(app, admin).put('/api/v1/settings/drc', {
      baseUrl: 'https://drc.example.test',
      tokenUrl: 'https://auth.example.test/oauth/token',
      clientId: 'sb-client-ABCD1234',
      clientSecret: 'super-secret-value-9876',
      autoSubmit: false,
    });
    expect(put.status).toBe(200);
    expect(put.body.clientIdMasked).toBe('****1234');
    expect(put.body.hasSecret).toBe(true);
    expect(JSON.stringify(put.body)).not.toContain('super-secret-value-9876');
    expect(JSON.stringify(put.body)).not.toContain('sb-client-ABCD1234');

    const raw = JSON.stringify(await mongoose.connection.db?.collection('companies').find({}).toArray());
    expect(raw).not.toContain('super-secret-value-9876');
    expect(raw).not.toContain('sb-client-ABCD1234');

    const stored = await Company.findById(company._id).select('+drc.clientSecret').lean();
    const secret = stored?.drc?.clientSecret as unknown as EncryptedValue;
    expect(decryptValue(secret, settings.userDataKeys)).toBe('super-secret-value-9876');
  });

  it('GET returns the settings without the secret', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'drc2@a.example' });
    const admin = await signIn(app, 'drc2@a.example');
    await as(app, admin).put('/api/v1/settings/drc', { clientSecret: 'hidden-secret-123' });
    const res = await as(app, admin).get('/api/v1/settings/drc');
    expect(res.status).toBe(200);
    expect(res.body.hasSecret).toBe(true);
    expect(res.body.sellerTrn).toBe(company.trn);
    expect(JSON.stringify(res.body)).not.toContain('hidden-secret-123');
  });

  it('refuses a non-https URL (400)', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'drc3@a.example' });
    const admin = await signIn(app, 'drc3@a.example');
    const res = await as(app, admin).put('/api/v1/settings/drc', { baseUrl: 'http://insecure.example.test' });
    expect(res.status).toBe(400);
  });

  it('a controller gets 403; a superadmin must name the company (400)', async () => {
    const companyA = await makeCompany();
    await makeCompany();
    await makeUser(settings, { role: 'controller', companyId: companyA._id, email: 'ctl@drc.example' });
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root@drc.example' });
    const controller = await signIn(app, 'ctl@drc.example');
    expect((await as(app, controller).get('/api/v1/settings/drc')).status).toBe(403);

    const sa = await signIn(app, 'root@drc.example');
    expect((await as(app, sa).get('/api/v1/settings/drc')).status).toBe(400);
    const picked = await as(app, sa).get(`/api/v1/settings/drc?companyId=${companyA._id}`);
    expect(picked.status).toBe(200);
    expect(picked.body.peppolParticipantId).toBe(companyA.peppolParticipantId);
  });

  it('an admin cannot read another company by passing its id (the query is ignored)', async () => {
    const companyA = await makeCompany();
    const companyB = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: companyA._id, email: 'drc4@a.example' });
    await makeUser(settings, { role: 'admin', companyId: companyB._id, email: 'drc4b@b.example' });
    const adminB = await signIn(app, 'drc4b@b.example');
    await as(app, adminB).put('/api/v1/settings/drc', { tokenUrl: 'https://b-only.example.test/token' });
    const adminA = await signIn(app, 'drc4@a.example');
    const res = await as(app, adminA).get(`/api/v1/settings/drc?companyId=${companyB._id}`);
    expect(res.body.tokenUrl).toBeNull();
  });
});
