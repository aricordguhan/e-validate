import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import argon2 from 'argon2';
import type { NextFunction, Request, Response } from 'express';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { AuditLog, Company, RefreshToken, User } from '../src/models/index.js';
import { requireRole } from '../src/middleware/requireRole.js';
import { emailHash } from '../src/security/hashing.js';
import { startTestDb, type TestDb } from './helpers/testDb.js';
import { testSettings } from './helpers/settings.js';
import { makeCompany, makeUser, TEST_PASSWORD, weakHash } from './helpers/people.js';

type Settings = ReturnType<typeof testSettings>;

let db: TestDb;
let settings: Settings;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db.stop();
});
beforeEach(async () => {
  await db.reset();
  settings = testSettings();
  // A fresh app per test: the login rate limit starts from zero.
  app = createApp({ logger: createLogger('silent'), settings });
});

interface Session {
  access?: string;
  refresh?: string;
  csrf?: string;
}

function cookieFrom(res: request.Response, name: string): string | undefined {
  const raw = res.headers['set-cookie'];
  const lines = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const line of lines) {
    if (line.startsWith(`${name}=`)) return line.slice(name.length + 1).split(';')[0];
  }
  return undefined;
}

function toCookieHeader(session: Session): string {
  return Object.entries(session)
    .filter(([, value]) => value)
    .map(
      ([key, value]) =>
        `${key === 'access' ? 'access_token' : key === 'refresh' ? 'refresh_token' : 'csrf'}=${value}`,
    )
    .join('; ');
}

async function getCsrf(): Promise<{ token: string; cookie: string }> {
  const res = await request(app).get('/api/auth/csrf');
  return { token: res.body.csrfToken as string, cookie: cookieFrom(res, 'csrf') ?? '' };
}

async function login(email: string, password = TEST_PASSWORD) {
  const csrf = await getCsrf();
  const res = await request(app)
    .post('/api/auth/login')
    .set('Cookie', `csrf=${csrf.cookie}`)
    .set('x-csrf-token', csrf.token)
    .send({ email, password });
  const session: Session = {
    access: cookieFrom(res, 'access_token'),
    refresh: cookieFrom(res, 'refresh_token'),
    csrf: csrf.cookie,
  };
  return { res, session };
}

async function postWithSession(path: string, session: Session, body: object = {}) {
  return request(app)
    .post(path)
    .set('Cookie', toCookieHeader(session))
    .set('x-csrf-token', session.csrf ?? '')
    .send(body);
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

async function seedCompanyUser(email = 'user1@test.example') {
  const company = await makeCompany();
  const user = await makeUser(settings, { role: 'user', companyId: company._id, email });
  return { company, user };
}

describe('login', () => {
  it('signs in and sets HttpOnly SameSite=Strict cookies; the body has no hash', async () => {
    await seedCompanyUser();
    const { res, session } = await login('user1@test.example');
    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe('user1@test.example');
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|argon2/);

    const raw = res.headers['set-cookie'] as unknown as string[];
    const access = raw.find((c) => c.startsWith('access_token='));
    const refresh = raw.find((c) => c.startsWith('refresh_token='));
    expect(access).toMatch(/HttpOnly/);
    expect(access).toMatch(/SameSite=Strict/);
    expect(refresh).toMatch(/Path=\/api\/auth\/refresh/);
    expect(refresh).toMatch(/HttpOnly/);
    expect(session.access && session.refresh).toBeTruthy();
  });

  it('gives the same status and message for an unknown e-mail and a wrong password', async () => {
    await seedCompanyUser();
    const unknown = await login('nobody@test.example');
    const wrong = await login('user1@test.example', 'not the password at all');
    expect(unknown.res.status).toBe(401);
    expect(wrong.res.status).toBe(401);
    expect(unknown.res.body.error).toEqual(wrong.res.body.error);
  });

  it('refuses a sign-in without the CSRF header, and with a header that does not match', async () => {
    await seedCompanyUser();
    const csrf = await getCsrf();
    const missing = await request(app)
      .post('/api/auth/login')
      .set('Cookie', `csrf=${csrf.cookie}`)
      .send({ email: 'user1@test.example', password: TEST_PASSWORD });
    expect(missing.status).toBe(403);
    expect(missing.body.error.code).toBe('csrf_failed');

    const mismatch = await request(app)
      .post('/api/auth/login')
      .set('Cookie', `csrf=${csrf.cookie}`)
      .set('x-csrf-token', 'wrong-token')
      .send({ email: 'user1@test.example', password: TEST_PASSWORD });
    expect(mismatch.status).toBe(403);
  });

  it('rate limits after 5 attempts for the same address and e-mail (429)', async () => {
    await seedCompanyUser();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const { res } = await login('user1@test.example', 'wrong-password-here');
      expect(res.status).toBe(401);
    }
    const blocked = await login('user1@test.example', 'wrong-password-here');
    expect(blocked.res.status).toBe(429);
    expect(blocked.res.body.error.code).toBe('rate_limited');
  });

  it('refuses an inactive user with the same message as a wrong password', async () => {
    const company = await makeCompany();
    await makeUser(settings, {
      role: 'user',
      companyId: company._id,
      email: 'gone@test.example',
      status: 'inactive',
    });
    const { res } = await login('gone@test.example');
    const wrong = await login('gone@test.example', 'nope nope nope');
    expect(res.status).toBe(401);
    expect(res.body.error).toEqual(wrong.res.body.error);
  });

  it('refuses a user of a suspended company (403) and ends their existing session', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'controller', companyId: company._id, email: 'ctl@test.example' });
    const { session } = await login('ctl@test.example');

    await Company.updateOne({ _id: company._id }, { status: 'suspended' });
    const again = await login('ctl@test.example');
    expect(again.res.status).toBe(403);
    expect(again.res.body.error.code).toBe('company_suspended');

    const me = await request(app)
      .get('/api/auth/me')
      .set(bearer(session.access ?? ''));
    expect(me.status).toBe(403);
  });

  it('upgrades an old password hash to the current parameters on sign-in', async () => {
    const company = await makeCompany();
    const oldHash = await weakHash(TEST_PASSWORD);
    const user = await makeUser(settings, {
      role: 'user',
      companyId: company._id,
      email: 'old@test.example',
      passwordHash: oldHash,
    });
    const current = { memoryCost: 19456, timeCost: 2, parallelism: 1 };
    expect(await argon2.needsRehash(oldHash, current)).toBe(true);

    const { res } = await login('old@test.example');
    expect(res.status).toBe(200);
    const stored = await User.findById(user._id).select('+passwordHash');
    expect(await argon2.needsRehash(stored!.passwordHash, current)).toBe(false);
  });

  it('writes audit entries for sign-in and failure, without the e-mail address', async () => {
    await seedCompanyUser('audit@test.example');
    await login('audit@test.example');
    await login('audit@test.example', 'wrong wrong wrong');
    const entries = await AuditLog.find({ action: { $in: ['auth.login', 'auth.login_failed'] } }).lean();
    expect(entries.map((e) => e.action).sort()).toEqual(['auth.login', 'auth.login_failed']);
    expect(JSON.stringify(entries)).not.toContain('audit@test.example');
  });
});

describe('access token checks', () => {
  async function validAccessToken(): Promise<string> {
    await seedCompanyUser('tok@test.example');
    const { session } = await login('tok@test.example');
    return session.access ?? '';
  }

  it('accepts a valid token on /me', async () => {
    const token = await validAccessToken();
    const res = await request(app).get('/api/auth/me').set(bearer(token));
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe('user');
  });

  it('refuses a request without any token (401)', async () => {
    const res = await request(app).get('/api/auth/me');
    expect(res.status).toBe(401);
  });

  it('refuses an expired token (401)', async () => {
    await seedCompanyUser('exp@test.example');
    const user = await User.findOne({ emailHash: emailHash('exp@test.example', settings.emailHashPepper) });
    const expired = jwt.sign(
      { sub: String(user!._id), role: 'user', cid: String(user!.companyId), tv: 0, fam: 'f' },
      settings.jwtSecret,
      { algorithm: 'HS256', issuer: settings.jwtIssuer, audience: settings.jwtAudience, expiresIn: -60 },
    );
    const res = await request(app).get('/api/auth/me').set(bearer(expired));
    expect(res.status).toBe(401);
  });

  it('refuses a token whose payload was changed (tampering)', async () => {
    const token = await validAccessToken();
    const [header, , signature] = token.split('.');
    const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
    payload.role = 'superadmin';
    const forged = `${header}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${signature}`;
    const res = await request(app).get('/api/auth/me').set(bearer(forged));
    expect(res.status).toBe(401);
  });

  it('refuses an unsigned token (alg none)', async () => {
    const token = await validAccessToken();
    const payload = token.split('.')[1]!;
    const unsigned = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${payload}.`;
    const res = await request(app).get('/api/auth/me').set(bearer(unsigned));
    expect(res.status).toBe(401);
  });

  it('refuses a token signed with another algorithm (HS512) even with the right secret', async () => {
    const token = await validAccessToken();
    const claims = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
    const hs512 = jwt.sign(
      { sub: claims.sub, role: claims.role, cid: claims.cid, tv: claims.tv, fam: claims.fam },
      settings.jwtSecret,
      { algorithm: 'HS512', issuer: settings.jwtIssuer, audience: settings.jwtAudience, expiresIn: 600 },
    );
    const res = await request(app).get('/api/auth/me').set(bearer(hs512));
    expect(res.status).toBe(401);
  });

  it('refuses a token with the wrong issuer or audience', async () => {
    const token = await validAccessToken();
    const claims = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
    const payload = { sub: claims.sub, role: claims.role, cid: claims.cid, tv: claims.tv, fam: claims.fam };
    const wrongIssuer = jwt.sign(payload, settings.jwtSecret, {
      algorithm: 'HS256',
      issuer: 'someone-else',
      audience: settings.jwtAudience,
      expiresIn: 600,
    });
    const wrongAudience = jwt.sign(payload, settings.jwtSecret, {
      algorithm: 'HS256',
      issuer: settings.jwtIssuer,
      audience: 'other-app',
      expiresIn: 600,
    });
    expect((await request(app).get('/api/auth/me').set(bearer(wrongIssuer))).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set(bearer(wrongAudience))).status).toBe(401);
  });

  it('gives the access token a 15-minute lifetime', async () => {
    const token = await validAccessToken();
    const claims = jwt.decode(token) as { iat: number; exp: number };
    expect(claims.exp - claims.iat).toBe(15 * 60);
  });
});

describe('refresh tokens', () => {
  it('rotates on use; reusing an old refresh token ends every session of that user', async () => {
    await seedCompanyUser('rot@test.example');
    const first = await login('rot@test.example');
    const staleAccess = first.session.access ?? '';

    const rotated = await postWithSession('/api/auth/refresh', first.session);
    expect(rotated.status).toBe(200);
    const second: Session = {
      access: cookieFrom(rotated, 'access_token'),
      refresh: cookieFrom(rotated, 'refresh_token'),
      csrf: first.session.csrf,
    };
    expect(second.refresh).not.toBe(first.session.refresh);

    // The old refresh token is reused: it is refused, and the new session is revoked too.
    const reuse = await postWithSession('/api/auth/refresh', first.session);
    expect(reuse.status).toBe(401);
    const afterReuse = await postWithSession('/api/auth/refresh', second);
    expect(afterReuse.status).toBe(401);
    expect(
      (
        await request(app)
          .get('/api/auth/me')
          .set(bearer(second.access ?? ''))
      ).status,
    ).toBe(401);
    expect((await request(app).get('/api/auth/me').set(bearer(staleAccess))).status).toBe(401);

    const reuseEntries = await AuditLog.countDocuments({ action: 'auth.refresh_reuse' });
    // Two reuse attempts: the old token, then the token that was revoked by the first reuse. One entry each.
    expect(reuseEntries).toBe(2);
  });

  it('refuses an expired refresh token (401)', async () => {
    await seedCompanyUser('expref@test.example');
    const { session } = await login('expref@test.example');
    await RefreshToken.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const res = await postWithSession('/api/auth/refresh', session);
    expect(res.status).toBe(401);
  });

  it('refuses a refresh without the CSRF token (403)', async () => {
    await seedCompanyUser('csrfref@test.example');
    const { session } = await login('csrfref@test.example');
    const res = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', toCookieHeader({ ...session, csrf: undefined }));
    expect(res.status).toBe(403);
  });
});

describe('logout', () => {
  it('logout ends this session: its access and refresh tokens stop working', async () => {
    await seedCompanyUser('out@test.example');
    const { session } = await login('out@test.example');
    const res = await postWithSession('/api/auth/logout', session);
    expect(res.status).toBe(204);
    expect(
      (
        await request(app)
          .get('/api/auth/me')
          .set(bearer(session.access ?? ''))
      ).status,
    ).toBe(401);
    expect((await postWithSession('/api/auth/refresh', session)).status).toBe(401);
  });

  it('logout-all ends every session of the user, but not other users', async () => {
    const { user } = await seedCompanyUser('all@test.example');
    const other = await makeUser(settings, {
      role: 'user',
      companyId: user.companyId ?? null,
      email: 'other@test.example',
    });
    const first = await login('all@test.example');
    const second = await login('all@test.example');
    const bystander = await login('other@test.example');
    expect(other._id).toBeTruthy();

    const res = await postWithSession('/api/auth/logout-all', first.session);
    expect(res.status).toBe(204);
    expect(
      (
        await request(app)
          .get('/api/auth/me')
          .set(bearer(second.session.access ?? ''))
      ).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .get('/api/auth/me')
          .set(bearer(bystander.session.access ?? ''))
      ).status,
    ).toBe(200);
  });

  it('refuses logout without the CSRF token (403)', async () => {
    await seedCompanyUser('nocsrf@test.example');
    const { session } = await login('nocsrf@test.example');
    const res = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', toCookieHeader({ ...session, csrf: undefined }));
    expect(res.status).toBe(403);
  });
});

describe('change password', () => {
  it('refuses a wrong current password (403)', async () => {
    await seedCompanyUser('cp1@test.example');
    const { session } = await login('cp1@test.example');
    const res = await postWithSession('/api/auth/change-password', session, {
      currentPassword: 'not it',
      newPassword: 'a brand new long password',
    });
    expect(res.status).toBe(403);
  });

  it('refuses a new password under 12 characters (400)', async () => {
    await seedCompanyUser('cp2@test.example');
    const { session } = await login('cp2@test.example');
    const res = await postWithSession('/api/auth/change-password', session, {
      currentPassword: TEST_PASSWORD,
      newPassword: 'short-one',
    });
    expect(res.status).toBe(400);
  });

  it('changes the password: the old one stops working, other sessions end, this one continues', async () => {
    await seedCompanyUser('cp3@test.example');
    const here = await login('cp3@test.example');
    const elsewhere = await login('cp3@test.example');

    const res = await postWithSession('/api/auth/change-password', here.session, {
      currentPassword: TEST_PASSWORD,
      newPassword: 'a brand new long password',
    });
    expect(res.status).toBe(200);
    expect(
      (
        await request(app)
          .get('/api/auth/me')
          .set(bearer(elsewhere.session.access ?? ''))
      ).status,
    ).toBe(401);

    const newAccess = cookieFrom(res, 'access_token') ?? '';
    expect((await request(app).get('/api/auth/me').set(bearer(newAccess))).status).toBe(200);
    expect((await login('cp3@test.example', TEST_PASSWORD)).res.status).toBe(401);
    expect((await login('cp3@test.example', 'a brand new long password')).res.status).toBe(200);
  });
});

describe('requireRole (server-side check)', () => {
  function run(role: 'user' | 'admin' | null, allowed: Parameters<typeof requireRole>) {
    const calls: unknown[] = [];
    const next = ((err?: unknown) => {
      calls.push(err);
    }) as NextFunction;
    const req = { user: role ? { id: 'x', role, companyId: 'c' } : undefined } as unknown as Request;
    requireRole(...allowed)(req, {} as Response, next);
    return calls[0];
  }

  it('lets an allowed role through and blocks others with 403', () => {
    expect(run('admin', ['admin'])).toBeUndefined();
    const denied = run('user', ['admin', 'controller']);
    expect(denied).toMatchObject({ status: 403 });
  });

  it('answers 401 when there is no signed-in user', () => {
    expect(run(null, ['admin'])).toMatchObject({ status: 401 });
  });
});
