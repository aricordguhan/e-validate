// An expired or ended session is always 401 on every protected route: verifyJwt runs before any scoped handler.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { User } from '../src/models/index.js';
import { startTestDb, type TestDb } from './helpers/testDb.js';
import { testSettings } from './helpers/settings.js';
import { makeCompany, makeUser } from './helpers/people.js';
import { signIn } from './helpers/api.js';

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
  app = createApp({ logger: createLogger('silent'), settings });
});

// A correctly signed token whose exp is in the past, with the claims the server issues.
function expiredToken(userId: string, role: string, companyId: string | null, tokenVersion: number) {
  return jwt.sign(
    {
      sub: userId,
      role,
      cid: companyId,
      tv: tokenVersion,
      fam: 'expired-family',
      exp: Math.floor(Date.now() / 1000) - 60,
    },
    settings.jwtSecret,
    { algorithm: 'HS256', issuer: settings.jwtIssuer, audience: settings.jwtAudience },
  );
}

const PROTECTED_GETS = [
  '/api/auth/me',
  '/api/v1/companies',
  '/api/v1/users',
  '/api/v1/erp-systems',
  '/api/v1/settings/drc',
  '/api/v1/batches',
  '/api/v1/documents',
  '/api/v1/documents/507f1f77bcf86cd799439011',
  '/api/v1/documents/507f1f77bcf86cd799439011/history',
  '/api/v1/documents/507f1f77bcf86cd799439011/printable',
  '/api/v1/incoming',
  '/api/v1/audit',
  '/api/v1/dashboard',
  '/api/v1/drc/pushes',
];

describe('an expired session is 401 everywhere', () => {
  it('every protected GET answers 401 session_invalid for an expired token', async () => {
    const company = await makeCompany();
    const admin = await makeUser(settings, {
      role: 'admin',
      companyId: company._id,
      email: 'exp1@a.example',
    });
    const token = expiredToken(String(admin._id), 'admin', String(company._id), 0);
    for (const path of PROTECTED_GETS) {
      const res = await request(app).get(path).set('Cookie', `access_token=${token}`);
      expect({ path, status: res.status, code: res.body?.error?.code }).toEqual({
        path,
        status: 401,
        code: 'session_invalid',
      });
    }
  });

  it('a validly signed token of a user whose tokenVersion moved on is 401 too', async () => {
    const company = await makeCompany();
    const admin = await makeUser(settings, {
      role: 'admin',
      companyId: company._id,
      email: 'exp2@a.example',
    });
    await signIn(app, 'exp2@a.example');
    await User.updateOne({ _id: admin._id }, { $inc: { tokenVersion: 1 } });
    const token = jwt.sign(
      { sub: String(admin._id), role: 'admin', cid: String(company._id), tv: 0, fam: 'old' },
      settings.jwtSecret,
      { algorithm: 'HS256', issuer: settings.jwtIssuer, audience: settings.jwtAudience, expiresIn: 600 },
    );
    const res = await request(app).get('/api/v1/documents').set('Cookie', `access_token=${token}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('session_invalid');
  });

  it('a request with no token is 401 unauthenticated', async () => {
    const res = await request(app).get('/api/v1/documents');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('unauthenticated');
  });
});
