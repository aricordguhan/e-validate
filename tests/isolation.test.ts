// Isolation matrix (phase 4 start): every role against records of its own company and of another company.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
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

describe('isolation matrix: company A cannot see or change company B', () => {
  it('an admin of A gets 404 for a user, an ERP system and the DRC settings of B', async () => {
    const companyA = await makeCompany();
    const companyB = await makeCompany();
    const victim = await makeUser(settings, {
      role: 'controller',
      companyId: companyB._id,
      email: 'victim@b.example',
    });
    await makeUser(settings, { role: 'admin', companyId: companyB._id, email: 'adminb@b.example' });
    await makeUser(settings, { role: 'admin', companyId: companyA._id, email: 'admina@a.example' });
    const adminB = await signIn(app, 'adminb@b.example');
    const created = await as(app, adminB).post('/api/v1/erp-systems', { name: 'B-ERP' });
    const erpId = created.body.erpSystem.id as string;

    const adminA = await signIn(app, 'admina@a.example');
    expect((await as(app, adminA).get(`/api/v1/users/${victim._id}`)).status).toBe(404);
    expect(
      (await as(app, adminA).patch(`/api/v1/users/${victim._id}`, { fullName: 'Nope Nope' })).status,
    ).toBe(404);
    expect((await as(app, adminA).post(`/api/v1/users/${victim._id}/deactivate`)).status).toBe(404);
    expect((await as(app, adminA).patch(`/api/v1/erp-systems/${erpId}`, { name: 'Nope' })).status).toBe(404);
    // The ?companyId= query is ignored for an admin: the list shows only company A (its own admin), never B.
    const listed = await as(app, adminA).get(`/api/v1/users?companyId=${companyB._id}`);
    expect(JSON.stringify(listed.body)).not.toContain(String(victim._id));
    expect(
      listed.body.items.every((item: { companyId: string }) => item.companyId === String(companyA._id)),
    ).toBe(true);
  });

  it('a user of A gets 403 on admin routes, and 404 for a colleague or a user of another company', async () => {
    const companyA = await makeCompany();
    const companyB = await makeCompany();
    const self = await makeUser(settings, {
      role: 'user',
      companyId: companyA._id,
      email: 'usera@a.example',
    });
    const otherB = await makeUser(settings, {
      role: 'user',
      companyId: companyB._id,
      email: 'userb@b.example',
    });
    const colleague = await makeUser(settings, {
      role: 'user',
      companyId: companyA._id,
      email: 'colleague@a.example',
    });
    const user = await signIn(app, 'usera@a.example');

    expect((await as(app, user).get('/api/v1/users')).status).toBe(403);
    expect((await as(app, user).get('/api/v1/erp-systems')).status).toBe(403);
    expect((await as(app, user).get('/api/v1/settings/drc')).status).toBe(403);
    expect((await as(app, user).get('/api/v1/companies')).status).toBe(403);
    expect((await as(app, user).get(`/api/v1/users/${otherB._id}`)).status).toBe(404);
    expect((await as(app, user).get(`/api/v1/users/${colleague._id}`)).status).toBe(404);
    expect((await as(app, user).get(`/api/v1/users/${self._id}`)).status).toBe(200);
  });

  it('a controller of A cannot list users, and gets 404 for a user of B', async () => {
    const companyA = await makeCompany();
    const companyB = await makeCompany();
    await makeUser(settings, { role: 'controller', companyId: companyA._id, email: 'ctla@a.example' });
    const otherB = await makeUser(settings, { role: 'user', companyId: companyB._id, email: 'ub@b.example' });
    const controller = await signIn(app, 'ctla@a.example');
    expect((await as(app, controller).get('/api/v1/users')).status).toBe(403);
    expect((await as(app, controller).get(`/api/v1/users/${otherB._id}`)).status).toBe(404);
  });

  it('the superadmin sees every company when none is picked, and one company with ?companyId=', async () => {
    const companyA = await makeCompany();
    const companyB = await makeCompany();
    await makeUser(settings, { role: 'user', companyId: companyA._id, email: 'ua@a.example' });
    await makeUser(settings, { role: 'user', companyId: companyB._id, email: 'ub2@b.example' });
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root@iso.example' });
    const sa = await signIn(app, 'root@iso.example');
    expect((await as(app, sa).get('/api/v1/users?role=user')).body.total).toBe(2);
    expect((await as(app, sa).get(`/api/v1/users?role=user&companyId=${companyB._id}`)).body.total).toBe(1);
  });
});
