// Security regression tests (phase 10): one test for each control in PLAN section 6 that is not covered elsewhere.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Writable } from 'node:stream';
import { deflateRawSync, crc32 } from 'node:zlib';
import ExcelJS from 'exceljs';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { User } from '../src/models/index.js';
import { checkZip } from '../src/ingest/zipGuard.js';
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
afterAll(() => db.stop());
beforeEach(async () => {
  await db.reset();
  settings = testSettings();
  app = createApp({ logger: createLogger('silent'), settings });
});

describe('response headers and CORS', () => {
  it('helmet headers are present and the framework name is not sent', async () => {
    const res = await request(app).get('/api/health');
    expect(res.headers['content-security-policy']).toMatch(/default-src 'self'/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('CORS is closed: a foreign origin is never allowed', async () => {
    const res = await request(app).get('/api/health').set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('input limits and injection', () => {
  it('a JSON body over 1 MB is refused with 413 before it is read', async () => {
    const big = JSON.stringify({ email: 'a@b.example', password: 'x'.repeat(2 * 1024 * 1024) });
    const res = await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send(big);
    expect(res.status).toBe(413);
  });

  it('a NoSQL operator in the login body is not a login (no 200, no 500)', async () => {
    // A real browser sends the CSRF token too; the request must still fail on the operator, not on the token.
    const csrf = await request(app).get('/api/auth/csrf');
    const token =
      (csrf.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('csrf=')) ?? '';
    const cookie = token.split(';')[0] ?? '';
    const res = await request(app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .set('Cookie', cookie)
      .set('x-csrf-token', csrf.body.csrfToken)
      .send('{"email":{"$gt":""},"password":"x"}');
    expect([400, 401]).toContain(res.status);
  });

  it('an error answer never shows a stack trace', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"broken"');
    expect(res.status).toBe(400);
    expect(res.text).not.toMatch(/\n\s+at /);
    expect(res.body.error).toHaveProperty('code');
  });
});

describe('a temporary password works only for changing it', () => {
  it('the account must change the password before any other request; then it works', async () => {
    const company = await makeCompany();
    const user = await makeUser(settings, {
      role: 'user',
      companyId: company._id,
      email: 'temp@t.example',
      password: 'temporary password 1',
    });
    await User.updateOne({ _id: user._id }, { $set: { mustChangePassword: true } });
    const actor = await signIn(app, 'temp@t.example', 'temporary password 1');

    const blocked = await as(app, actor).get('/api/v1/documents');
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('password_change_required');

    const me = await as(app, actor).get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.user.mustChangePassword).toBe(true);

    const changed = await as(app, actor).post('/api/auth/change-password', {
      currentPassword: 'temporary password 1',
      newPassword: 'a brand new long password',
    });
    expect(changed.status).toBe(200);

    // The new session (the one the change issued) works for the cockpit.
    const after = await signIn(app, 'temp@t.example', 'a brand new long password');
    expect((await as(app, after).get('/api/v1/documents')).status).toBe(200);
  });
});

describe('logs never carry secrets', () => {
  it('redacts cookies, authorization, passwords, secrets and keys', () => {
    let written = '';
    const sink = new Writable({
      write(chunk: Buffer, _enc, done) {
        written += chunk.toString('utf8');
        done();
      },
    });
    const logger = createLogger('info', sink);
    logger.info(
      {
        req: {
          headers: {
            cookie: 'access_token=SECRETCOOKIE',
            authorization: 'Bearer SECRETBEARER',
            'x-api-key': 'ecm_SECRETKEY',
          },
        },
        body: {
          password: 'SECRETPASS',
          tempPassword: 'SECRETTEMP',
          clientSecret: 'SECRETCLIENT',
          nested: { apiKey: 'SECRETAPI' },
        },
        keep: 'visible-value',
      },
      'request handled',
    );
    expect(written).toContain('visible-value');
    expect(written).toContain('[REDACTED]');
    for (const secret of [
      'SECRETCOOKIE',
      'SECRETBEARER',
      'SECRETKEY',
      'SECRETPASS',
      'SECRETTEMP',
      'SECRETCLIENT',
      'SECRETAPI',
    ]) {
      expect(written).not.toContain(secret);
    }
  });
});

// A minimal one-file zip archive: the zip structure is written by hand so that its sizes can be chosen.
function zipOf(name: string, data: Buffer): Buffer {
  const packed = deflateRawSync(data);
  const crc = crc32(data);
  const nameBuf = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  const localSize = 30 + nameBuf.length + packed.length;
  central.writeUInt32LE(0, 42);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + nameBuf.length, 12);
  end.writeUInt32LE(localSize, 16);
  return Buffer.concat([local, nameBuf, packed, central, nameBuf, end]);
}

describe('uploaded Excel files are checked before they are read', () => {
  it('a file that is not a zip archive is refused (not parsed)', () => {
    expect(checkZip(Buffer.from('this is not an xlsx file at all, just text')).ok).toBe(false);
  });

  it('a zip bomb (2 MB of zeros in a few KB) is refused by the compression ratio', () => {
    const bomb = zipOf('xl/worksheets/sheet1.xml', Buffer.alloc(2 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(10 * 1024);
    expect(checkZip(bomb)).toEqual({ ok: false, reason: 'ratio' });
  });

  it('a genuine workbook passes the check', async () => {
    const book = new ExcelJS.Workbook();
    book.addWorksheet('Invoices').addRow(['docNumber', 'docType']);
    const file = Buffer.from(await book.xlsx.writeBuffer());
    expect(checkZip(file)).toEqual({ ok: true });
  });

  it('a bomb uploaded as .xlsx is answered with a file error and nothing is imported', async () => {
    const company = await makeCompany();
    await makeUser(settings, { role: 'user', companyId: company._id, email: 'bomb@b.example' });
    const actor = await signIn(app, 'bomb@b.example');
    const bomb = zipOf('xl/worksheets/sheet1.xml', Buffer.alloc(2 * 1024 * 1024));
    const res = await request(app)
      .post('/api/v1/ingest/preview?format=xlsx')
      .set('Cookie', actor.cookie)
      .set('x-csrf-token', actor.csrf)
      .attach('file', bomb, {
        filename: 'bomb.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
    expect(res.status).toBe(200);
    expect(res.body.fileErrors[0].message).toMatch(/too large when unpacked/);
    expect(res.body.invoices).toEqual([]);
  });
});
