import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { Company, User } from '../src/models/index.js';
import { startTestDb, type TestDb } from './helpers/testDb.js';
import { testSettings } from './helpers/settings.js';
import { makeCompany, makeUser, TEST_PASSWORD } from './helpers/people.js';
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

const newCompanyBody = (n: number) => ({
  company: {
    name: `Client Company ${n}`,
    trn: String(100000000000100 + n),
    country: 'AE',
    peppolParticipantId: `0235:${2000000000 + n}`,
  },
  admin: {
    fullName: 'First Admin',
    email: `admin${n}@client.example`,
    tempPassword: TEST_PASSWORD,
  },
});

describe('superadmin creates a company and its first admin in one step', () => {
  it('creates both, the admin belongs to the new company, and an audit entry is written', async () => {
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root@test.example' });
    const sa = await signIn(app, 'root@test.example');

    const res = await as(app, sa).post('/api/v1/companies', newCompanyBody(1));
    expect(res.status).toBe(201);
    expect(res.body.company.name).toBe('Client Company 1');
    expect(res.body.admin.role).toBe('admin');
    expect(res.body.admin.companyId).toBe(res.body.company.id);
    expect(res.body.admin.email).toBe('admin1@client.example');

    const adminDoc = await User.findById(res.body.admin.id);
    expect(adminDoc?.mustChangePassword).toBe(true);
  });

  it('rolls back the company when the admin cannot be created (no half-made company)', async () => {
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root2@test.example' });
    const sa = await signIn(app, 'root2@test.example');
    const first = await as(app, sa).post('/api/v1/companies', newCompanyBody(2));
    expect(first.status).toBe(201);

    // Same admin e-mail again: the admin insert fails, so the second company must not stay.
    const second = await as(app, sa).post('/api/v1/companies', {
      ...newCompanyBody(3),
      admin: { ...newCompanyBody(3).admin, email: 'admin2@client.example' },
    });
    expect(second.status).toBe(409);
    expect(await Company.countDocuments({ trn: String(100000000000103) })).toBe(0);
  });

  it('answers a duplicate TRN with 409 and a generic message', async () => {
    await makeCompany();
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root3@test.example' });
    const sa = await signIn(app, 'root3@test.example');
    const res = await as(app, sa).post('/api/v1/companies', {
      ...newCompanyBody(4),
      company: { ...newCompanyBody(4).company, trn: String(100000000000001) },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('duplicate');
  });

  it('refuses a password shorter than 12 characters (400)', async () => {
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root4@test.example' });
    const sa = await signIn(app, 'root4@test.example');
    const body = newCompanyBody(5);
    const res = await as(app, sa).post('/api/v1/companies', {
      ...body,
      admin: { ...body.admin, tempPassword: 'short' },
    });
    expect(res.status).toBe(400);
  });

  it('refuses unknown fields such as a role in the admin payload (400)', async () => {
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root5@test.example' });
    const sa = await signIn(app, 'root5@test.example');
    const body = newCompanyBody(6);
    const res = await as(app, sa).post('/api/v1/companies', {
      ...body,
      admin: { ...body.admin, role: 'superadmin' },
    });
    expect(res.status).toBe(400);
  });
});

describe('company suspension and access', () => {
  it('suspending blocks the company users at once; reactivating restores them', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root6@test.example' });
    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'adm6@test.example' });
    const sa = await signIn(app, 'root6@test.example');
    const admin = await signIn(app, 'adm6@test.example');
    expect((await as(app, admin).get('/api/auth/me')).status).toBe(200);

    const suspended = await as(app, sa).post(`/api/v1/companies/${company._id}/suspend`, {
      reason: 'unpaid invoices',
    });
    expect(suspended.status).toBe(200);
    expect(suspended.body.status).toBe('suspended');
    // Suspension ends the sessions first, so the old token is refused (401) before the company check.
    expect((await as(app, admin).get('/api/auth/me')).status).toBe(401);
    expect((await as(app, admin).get('/api/v1/companies/current')).status).toBe(401);

    // Superadmin can still see the suspended company.
    expect((await as(app, sa).get(`/api/v1/companies/${company._id}`)).status).toBe(200);

    await as(app, sa).post(`/api/v1/companies/${company._id}/reactivate`);
    const again = await signIn(app, 'adm6@test.example');
    expect((await as(app, again).get('/api/auth/me')).status).toBe(200);
  });

  it('a company admin cannot create companies or list them (403)', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'adm7@test.example' });
    const admin = await signIn(app, 'adm7@test.example');
    expect((await as(app, admin).get('/api/v1/companies')).status).toBe(403);
    expect((await as(app, admin).post('/api/v1/companies', newCompanyBody(7))).status).toBe(403);
  });

  it('GET /companies/current returns only the own company; superadmin has none (404)', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'controller', companyId: company._id, email: 'ctl8@test.example' });
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root8@test.example' });
    const controller = await signIn(app, 'ctl8@test.example');
    const current = await as(app, controller).get('/api/v1/companies/current');
    expect(current.status).toBe(200);
    expect(current.body.id).toBe(String(company._id));
    const sa = await signIn(app, 'root8@test.example');
    // PLAN: /companies/current is for admin, controller and user. A superadmin has no company: 403 by role.
    expect((await as(app, sa).get('/api/v1/companies/current')).status).toBe(403);
  });

  it('lists companies with filters and counts; search is literal text, not a pattern', async () => {
    await makeCompany();
    await makeCompany();
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root9@test.example' });
    const sa = await signIn(app, 'root9@test.example');
    const all = await as(app, sa).get('/api/v1/companies?page=1&pageSize=10');
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(2);
    expect(all.body.items[0]).toHaveProperty('userCount');
    const literal = await as(app, sa).get('/api/v1/companies?q=.*');
    expect(literal.body.total).toBe(0);
  });

  it('an unknown or malformed company id answers 404', async () => {
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root10@test.example' });
    const sa = await signIn(app, 'root10@test.example');
    expect((await as(app, sa).get('/api/v1/companies/not-an-id')).status).toBe(404);
    expect((await as(app, sa).get('/api/v1/companies/64b000000000000000000999')).status).toBe(404);
  });
});
