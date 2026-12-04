import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { DOCUMENT_STATUSES } from '../src/shared/index.js';
import { runSeed } from '../src/scripts/seed.js';
import { decryptValue } from '../src/security/crypto.js';
import { AuditLog, Company, Document, ErpSystem, User } from '../src/models/index.js';
import { startTestDb, testKeyRing, TEST_PEPPER, type TestDb } from './helpers/testDb.js';

let db: TestDb;
const keyRing = testKeyRing();
const SUPER_EMAIL = 'root@platform.example';
const SUPER_PASSWORD = 'correct horse battery';

const input = () => ({
  superadminEmail: SUPER_EMAIL,
  superadminPassword: SUPER_PASSWORD,
  emailHashPepper: TEST_PEPPER,
  apiKeyPepper: TEST_PEPPER,
  keyRing,
});

beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db.stop();
});
beforeEach(async () => {
  await db.reset();
});

describe('seed', () => {
  it('creates the superadmin, two demo companies and their users, ERP systems and documents', async () => {
    const result = await runSeed(input());
    expect(result.seeded).toBe(true);

    expect(await Company.countDocuments({})).toBe(2);
    expect(await User.countDocuments({ role: 'superadmin' })).toBe(1);
    expect(await User.countDocuments({ role: 'admin' })).toBe(2);
    expect(await User.countDocuments({ role: 'controller' })).toBe(2);
    expect(await User.countDocuments({ role: 'user' })).toBe(4);
    expect(await ErpSystem.countDocuments({})).toBe(2);
    expect(await AuditLog.countDocuments({ action: 'company.create' })).toBe(2);

    // Every status is present, for both companies.
    const documents = await Document.find({}).lean();
    expect(documents).toHaveLength(16);
    for (const company of await Company.find({}).lean()) {
      const statuses = new Set(
        documents.filter((d) => String(d.companyId) === String(company._id)).map((d) => d.status),
      );
      expect([...statuses].sort()).toEqual([...DOCUMENT_STATUSES].sort());
    }

    // Demo credentials and API keys are returned once, for the command line output.
    expect(result.credentials).toHaveLength(8);
    expect(result.apiKeys).toHaveLength(2);
    expect(result.apiKeys[0]?.key.startsWith('ecm_')).toBe(true);
  });

  it('stores no plain e-mail or name in the users collection', async () => {
    await runSeed(input());
    const raw = await mongoose.connection.db?.collection('users').find({}).toArray();
    const text = JSON.stringify(raw);
    expect(text).not.toContain(SUPER_EMAIL);
    expect(text).not.toContain('admin@demo-a.example');
    expect(text).not.toContain('Demo Company Admin');
    expect(text).not.toContain(SUPER_PASSWORD);

    const superadmin = await User.findOne({ role: 'superadmin' }).lean();
    expect(decryptValue(superadmin!.email as never, keyRing)).toBe(SUPER_EMAIL);
  });

  it('does nothing when users already exist', async () => {
    await runSeed(input());
    const second = await runSeed(input());
    expect(second.seeded).toBe(false);
    expect(await User.countDocuments({})).toBe(9);
  });

  it('refuses a superadmin password shorter than 12 characters and creates nothing', async () => {
    await expect(runSeed({ ...input(), superadminPassword: 'short-pass' })).rejects.toThrow(/at least 12/);
    expect(await User.countDocuments({})).toBe(0);
  });
});
