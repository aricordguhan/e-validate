// The DRC push endpoint with optional HTTP Basic auth (DRC_PUSH_USER / DRC_PUSH_PASSWORD), and the log hygiene around it.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/utils/logger.js';
import { DrcPush } from '../../src/models/index.js';
import { safePath } from '../../src/middleware/errorHandler.js';
import { startTestDb, type TestDb } from '../helpers/testDb.js';
import { testSettings } from '../helpers/settings.js';
import { fixture, PUSH_TOKEN, SEND_SYSTEM, testDrcRuntime } from '../helpers/drc.js';

let db: TestDb;
beforeAll(async () => {
  db = await startTestDb();
});
afterAll(() => db.stop());
beforeEach(async () => {
  await db.reset();
});

const USER = 'sap-push-user';
const PASSWORD = 'a-long-push-password-1';
const basic = (user: string, password: string) =>
  Buffer.from(`${user}:${password}`, 'utf8').toString('base64');

function appWith(drc: Parameters<typeof testDrcRuntime>[0], lines: string[] = []) {
  const sink = { write: (chunk: string) => void lines.push(chunk) };
  return createApp({
    logger: createLogger('debug', sink),
    settings: testSettings(),
    drc: testDrcRuntime(drc),
  });
}

const send = (app: ReturnType<typeof createApp>, authorization?: string) => {
  const req = request(app)
    .post(`/api/v1/drc/push/${PUSH_TOKEN}`)
    .set('systemid', SEND_SYSTEM)
    .set('Content-Type', 'text/xml; charset=utf-8');
  if (authorization !== undefined) req.set('Authorization', authorization);
  return req.send(fixture('anon-push-36-delivery-receipt.xml'));
};

describe('with DRC_PUSH_USER and DRC_PUSH_PASSWORD set', () => {
  const app = appWith({ pushUser: USER, pushPassword: PASSWORD });

  it('a push without an Authorization header is 401 and nothing is stored', async () => {
    const res = await send(app);
    expect(res.status).toBe(401);
    expect(await DrcPush.countDocuments()).toBe(0);
  });

  it('a wrong password is 401 and nothing is stored', async () => {
    const res = await send(app, `Basic ${basic(USER, 'not-the-password-at-all')}`);
    expect(res.status).toBe(401);
    expect(await DrcPush.countDocuments()).toBe(0);
  });

  it('a wrong user is 401', async () => {
    expect((await send(app, `Basic ${basic('someone-else', PASSWORD)}`)).status).toBe(401);
  });

  it('another scheme with the right credentials is 401', async () => {
    expect((await send(app, `Bearer ${basic(USER, PASSWORD)}`)).status).toBe(401);
  });

  it('the right credentials are accepted: SUCCESS and stored', async () => {
    const res = await send(app, `Basic ${basic(USER, PASSWORD)}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('<Status>SUCCESS</Status>');
    expect(await DrcPush.countDocuments()).toBe(1);
  });

  it('the scheme name is not case-sensitive', async () => {
    const res = await send(app, `basic ${basic(USER, PASSWORD)}`);
    expect(res.status).toBe(200);
  });
});

describe('without the Basic settings', () => {
  it('the push works with the URL token and systemid only, as before', async () => {
    const app = appWith({});
    const res = await send(app);
    expect(res.status).toBe(200);
    expect(res.text).toContain('<Status>SUCCESS</Status>');
  });
});

describe('logs never carry the token, the password or the Authorization value', () => {
  it('refused and accepted pushes write no token, password or credential', async () => {
    const lines: string[] = [];
    const app = appWith({ pushUser: USER, pushPassword: PASSWORD }, lines);
    await send(app, `Basic ${basic(USER, 'wrong-password-value')}`);
    await send(app, `Basic ${basic(USER, PASSWORD)}`);
    const logged = lines.join('\n');
    expect(logged).toContain('drc push');
    expect(logged).not.toContain(PUSH_TOKEN);
    expect(logged).not.toContain(PASSWORD);
    expect(logged).not.toContain(basic(USER, PASSWORD));
    expect(logged).not.toContain('wrong-password-value');
    // The refusal reason may say 'basic auth'; a credential value (Basic + base64) must not appear.
    expect(logged).not.toMatch(/Basic [A-Za-z0-9+/=]{8,}/);
  });
});

describe('the push token is masked wherever a path is logged', () => {
  it('masks the segment after /api/v1/drc/push/ and leaves other paths alone', () => {
    expect(safePath('/api/v1/drc/push/SECRET-TOKEN-VALUE')).toBe('/api/v1/drc/push/[REDACTED]');
    expect(safePath('/api/v1/documents/123')).toBe('/api/v1/documents/123');
    expect(safePath('/api/v1/drc/push/SECRET/extra')).toBe('/api/v1/drc/push/[REDACTED]/extra');
  });
});
