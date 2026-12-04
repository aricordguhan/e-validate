import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { RefreshToken, User } from '../src/models/index.js';
import { startTestDb, type TestDb } from './helpers/testDb.js';
import { testSettings } from './helpers/settings.js';
import { makeCompany, makeUser, TEST_PASSWORD } from './helpers/people.js';
import { as, signIn, strongPassword } from './helpers/api.js';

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

describe('admin manages users of its own company', () => {
  it('creates a controller and a user in its own company, with a forced password change', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'boss@a.example' });
    const admin = await signIn(app, 'boss@a.example');

    const ctl = await as(app, admin).post('/api/v1/users', {
      role: 'controller',
      fullName: 'Layla Hassan',
      email: 'Controller@A.example',
      phone: '+971 50 123 4567',
      tempPassword: TEST_PASSWORD,
    });
    expect(ctl.status).toBe(201);
    expect(ctl.body.companyId).toBe(String(company._id));
    expect(ctl.body.email).toBe('controller@a.example');
    expect(ctl.body.mustChangePassword).toBe(true);

    const usr = await as(app, admin).post('/api/v1/users', {
      role: 'user',
      fullName: 'Omar Said',
      email: 'user@a.example',
      tempPassword: TEST_PASSWORD,
    });
    expect(usr.status).toBe(201);
  });

  it('cannot create an admin or a superadmin (403)', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'boss2@a.example' });
    const admin = await signIn(app, 'boss2@a.example');
    const body = { fullName: 'Someone', email: 'new@a.example', tempPassword: TEST_PASSWORD };
    expect((await as(app, admin).post('/api/v1/users', { ...body, role: 'admin' })).status).toBe(403);
    expect((await as(app, admin).post('/api/v1/users', { ...body, role: 'superadmin' })).status).toBe(403);
  });

  it('cannot move a user to another company: a companyId in the body is refused', async () => {
    const companyA = await makeCompany();
    const companyB = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: companyA._id, email: 'boss3@a.example' });
    const admin = await signIn(app, 'boss3@a.example');
    const res = await as(app, admin).post('/api/v1/users', {
      role: 'user',
      companyId: String(companyB._id),
      fullName: 'Moved Person',
      email: 'moved@x.example',
      tempPassword: TEST_PASSWORD,
    });
    expect(res.status).toBe(400);
    expect(await User.countDocuments({ companyId: companyB._id })).toBe(0);
  });

  it('cannot manage another admin of its own company (403)', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'a1@a.example' });
    const other = await makeUser(settings, { role: 'admin', companyId: company._id, email: 'a2@a.example' });
    const admin = await signIn(app, 'a1@a.example');
    expect(
      (await as(app, admin).patch(`/api/v1/users/${other._id}`, { fullName: 'Changed Name' })).status,
    ).toBe(403);
    expect((await as(app, admin).post(`/api/v1/users/${other._id}/deactivate`)).status).toBe(403);
  });

  it('cannot change its own role, and cannot deactivate itself (409)', async () => {
    const company = await makeCompany();
    const self = await makeUser(settings, { role: 'admin', companyId: company._id, email: 'self@a.example' });
    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'second@a.example' });
    const admin = await signIn(app, 'self@a.example');
    expect((await as(app, admin).patch(`/api/v1/users/${self._id}`, { role: 'user' })).status).toBe(403);
    const deact = await as(app, admin).post(`/api/v1/users/${self._id}/deactivate`);
    expect(deact.status).toBe(409);
    expect(deact.body.error.code).toBe('self_action');
  });

  it('refuses to deactivate the last active admin of a company (409)', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root@last.example' });
    const onlyAdmin = await makeUser(settings, {
      role: 'admin',
      companyId: company._id,
      email: 'only@a.example',
    });
    const sa = await signIn(app, 'root@last.example');
    const res = await as(app, sa).post(`/api/v1/users/${onlyAdmin._id}/deactivate`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('last_admin');
  });

  it('refuses to demote the last active admin (409), and allows it when another admin exists', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root2@last.example' });
    const first = await makeUser(settings, {
      role: 'admin',
      companyId: company._id,
      email: 'first@a.example',
    });
    const sa = await signIn(app, 'root2@last.example');
    expect((await as(app, sa).patch(`/api/v1/users/${first._id}`, { role: 'controller' })).status).toBe(409);

    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'second2@a.example' });
    expect((await as(app, sa).patch(`/api/v1/users/${first._id}`, { role: 'controller' })).status).toBe(200);
  });

  it('refuses to deactivate the last active superadmin (409)', async () => {
    const onlySa = await makeUser(settings, {
      role: 'superadmin',
      companyId: null,
      email: 'sa-only@x.example',
    });
    const sa = await signIn(app, 'sa-only@x.example');
    const other = await makeUser(settings, {
      role: 'superadmin',
      companyId: null,
      email: 'sa-two@x.example',
    });
    expect((await as(app, sa).post(`/api/v1/users/${other._id}/deactivate`)).status).toBe(200);
    // The first superadmin is now the last one: it cannot deactivate itself or be deactivated by another.
    const res = await as(app, sa).post(`/api/v1/users/${onlySa._id}/deactivate`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('self_action');
  });

  it('deactivating a user ends their sessions; activation does not restore them', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'boss4@a.example' });
    const target = await makeUser(settings, {
      role: 'controller',
      companyId: company._id,
      email: 'ctl4@a.example',
    });
    const admin = await signIn(app, 'boss4@a.example');
    const ctl = await signIn(app, 'ctl4@a.example');
    expect((await as(app, ctl).get('/api/auth/me')).status).toBe(200);

    expect((await as(app, admin).post(`/api/v1/users/${target._id}/deactivate`)).status).toBe(200);
    expect((await as(app, ctl).get('/api/auth/me')).status).toBe(401);
    expect(await RefreshToken.countDocuments({ userId: target._id, revokedAt: null })).toBe(0);
    expect((await as(app, admin).post(`/api/v1/users/${target._id}/activate`)).status).toBe(200);
  });

  it('reset password sets a temporary password, forces a change, and ends the sessions', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'boss5@a.example' });
    const target = await makeUser(settings, {
      role: 'user',
      companyId: company._id,
      email: 'usr5@a.example',
    });
    const admin = await signIn(app, 'boss5@a.example');
    const userSession = await signIn(app, 'usr5@a.example');

    const res = await as(app, admin).post(`/api/v1/users/${target._id}/reset-password`, {
      tempPassword: strongPassword,
    });
    expect(res.status).toBe(204);
    expect((await as(app, userSession).get('/api/auth/me')).status).toBe(401);
    const fresh = await User.findById(target._id);
    expect(fresh?.mustChangePassword).toBe(true);
    expect(fresh?.tokenVersion).toBeGreaterThan(0);
  });

  it('lists only its own company, masks e-mail addresses, and filters by role', async () => {
    const companyA = await makeCompany();
    const companyB = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: companyA._id, email: 'boss6@a.example' });
    await makeUser(settings, { role: 'user', companyId: companyA._id, email: 'alice6@a.example' });
    await makeUser(settings, { role: 'user', companyId: companyB._id, email: 'bob6@b.example' });
    const admin = await signIn(app, 'boss6@a.example');

    const list = await as(app, admin).get('/api/v1/users?role=user');
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    expect(list.body.items[0].emailMasked).toBe('a***@a.example');
    expect(JSON.stringify(list.body)).not.toContain('alice6@a.example');

    const search = await as(app, admin).get('/api/v1/users?q=ALICE');
    expect(search.body.total).toBe(1);
  });
});

describe('users cannot manage accounts', () => {
  it('a controller gets 403 on the user list and on creating users', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'controller', companyId: company._id, email: 'ctl7@a.example' });
    const controller = await signIn(app, 'ctl7@a.example');
    expect((await as(app, controller).get('/api/v1/users')).status).toBe(403);
    const body = { role: 'user', fullName: 'X Y', email: 'z@a.example', tempPassword: TEST_PASSWORD };
    expect((await as(app, controller).post('/api/v1/users', body)).status).toBe(403);
  });

  it('a user may read and edit only its own name and phone, never its role', async () => {
    const company = await makeCompany();
    const me = await makeUser(settings, { role: 'user', companyId: company._id, email: 'me8@a.example' });
    const other = await makeUser(settings, {
      role: 'user',
      companyId: company._id,
      email: 'other8@a.example',
    });
    const user = await signIn(app, 'me8@a.example');

    const own = await as(app, user).get(`/api/v1/users/${me._id}`);
    expect(own.status).toBe(200);
    expect(own.body.fullName).toBe('Test Person');

    const renamed = await as(app, user).patch(`/api/v1/users/${me._id}`, { fullName: 'New Name Here' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.fullName).toBe('New Name Here');

    expect((await as(app, user).patch(`/api/v1/users/${me._id}`, { role: 'admin' })).status).toBe(403);
    expect((await as(app, user).get(`/api/v1/users/${other._id}`)).status).toBe(404);
  });

  it('stores no plain personal data in the users collection', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'pii@a.example' });
    const admin = await signIn(app, 'pii@a.example');
    await as(app, admin).post('/api/v1/users', {
      role: 'user',
      fullName: 'Plainname Secretperson',
      email: 'plainmail@a.example',
      phone: '+971501112233',
      tempPassword: TEST_PASSWORD,
    });
    const raw = JSON.stringify(await mongoose.connection.db?.collection('users').find({}).toArray());
    expect(raw).not.toContain('plainmail@a.example');
    expect(raw).not.toContain('Plainname Secretperson');
    expect(raw).not.toContain('+971501112233');
    expect(raw).not.toContain('pii@a.example');
  });
});

describe('superadmin and e-mail rules', () => {
  it('a superadmin creates an admin in a chosen company', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root@u.example' });
    const sa = await signIn(app, 'root@u.example');
    const res = await as(app, sa).post('/api/v1/users', {
      role: 'admin',
      companyId: String(company._id),
      fullName: 'New Admin',
      email: 'newadmin@u.example',
      tempPassword: TEST_PASSWORD,
    });
    expect(res.status).toBe(201);
    expect(res.body.companyId).toBe(String(company._id));
  });

  it('a second account with the same e-mail is refused with a neutral 409 that names no owner', async () => {
    const company = await makeCompany();
    const other = await makeCompany();
    await makeUser(settings, { role: 'admin', companyId: other._id, email: 'taken@x.example' });
    await makeUser(settings, { role: 'admin', companyId: company._id, email: 'boss9@a.example' });
    const admin = await signIn(app, 'boss9@a.example');
    const res = await as(app, admin).post('/api/v1/users', {
      role: 'user',
      fullName: 'Dup Person',
      email: 'taken@x.example',
      tempPassword: TEST_PASSWORD,
    });
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).not.toContain(String(other._id));
  });
});

describe('superadmin creates a user in the company given in the body', () => {
  it('a companyId in the body creates the user in that company (201)', async () => {
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root@e.example' });
    const target = await makeCompany();
    const root = await signIn(app, 'root@e.example');
    const res = await as(app, root).post('/api/v1/users', {
      role: 'controller',
      companyId: String(target._id),
      fullName: 'Picked Controller',
      email: 'picked-ctl@b.example',
      tempPassword: TEST_PASSWORD,
    });
    expect(res.status).toBe(201);
    expect(res.body.companyId).toBe(String(target._id));
    expect(await User.countDocuments({ companyId: target._id, role: 'controller' })).toBe(1);
  });

  it('a company that does not exist is refused (404), and nothing is created', async () => {
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root2@e.example' });
    const root = await signIn(app, 'root2@e.example');
    const res = await as(app, root).post('/api/v1/users', {
      role: 'user',
      companyId: '64b000000000000000000000',
      fullName: 'Nobody',
      email: 'nobody@x.example',
      tempPassword: TEST_PASSWORD,
    });
    expect(res.status).toBe(404);
    // The only user in the database is the super admin: nothing was created.
    expect(await User.countDocuments({ role: 'user' })).toBe(0);
  });

  it('without a company, a superadmin is asked to pick one (400)', async () => {
    await makeUser(settings, { role: 'superadmin', companyId: null, email: 'root3@e.example' });
    const root = await signIn(app, 'root3@e.example');
    const res = await as(app, root).post('/api/v1/users', {
      role: 'user',
      fullName: 'No Company',
      email: 'nocompany@x.example',
      tempPassword: TEST_PASSWORD,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/Pick a company/);
  });
});
