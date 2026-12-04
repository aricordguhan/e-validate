import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { scopedRepo } from '../src/security/scope.js';
import {
  AuditLog,
  AuditLogImmutableError,
  Company,
  Document,
  DrcPush,
  ErpSystem,
  RefreshToken,
  User,
} from '../src/models/index.js';
import { encryptValue } from '../src/security/crypto.js';
import { emailHash } from '../src/security/hashing.js';
import { loose, startTestDb, testKeyRing, TEST_PEPPER, type TestDb } from './helpers/testDb.js';

let db: TestDb;
const ring = testKeyRing();
const hex = (seed: string) => emailHash(seed, TEST_PEPPER);
const TRN = (n: number) => String(100000000000000 + n);
const PEPPOL = (n: number) => `0235:${1000000000 + n}`;

beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db.stop();
});
beforeEach(async () => {
  await db.reset();
});

async function makeCompany(n: number, name = `Company ${n}`) {
  return Company.create(loose({ name, trn: TRN(n), peppolParticipantId: PEPPOL(n), createdBy: null }));
}

function piiUser(role: 'superadmin' | 'admin' | 'controller' | 'user', companyId: unknown, local: string) {
  return {
    role,
    companyId,
    emailHash: hex(local),
    email: encryptValue(`${local}@example.test`, ring),
    fullName: encryptValue(`Name ${local}`, ring),
    passwordHash: '$argon2id$v=19$m=19456,t=2,p=1$placeholder$placeholder',
  };
}

function docInput(
  companyId: unknown,
  ownerId: unknown,
  docNumber: string,
  sellerTrn: string,
  extra: object = {},
) {
  return {
    companyId,
    ownerId,
    ownerType: 'user',
    country: 'AE',
    docType: 'invoice',
    docNumber,
    uuid: `uuid-${String(companyId)}-${docNumber}-${sellerTrn}`,
    issueDate: new Date('2026-12-01'),
    currency: 'AED',
    seller: { name: 'Seller', trn: sellerTrn, endpointId: '0235:1234567890', emirate: 'DXB' },
    buyer: { name: 'Buyer' },
    lines: [
      {
        lineNo: 1,
        description: 'Item',
        quantity: 1,
        unitCode: 'EA',
        unitPrice: '100.00',
        vatCategory: 'S',
        vatRate: 5,
        lineNet: '100.00',
      },
    ],
    totals: {
      lineExtension: '100.00',
      taxExclusive: '100.00',
      vatTotal: '5.00',
      taxInclusive: '105.00',
      payable: '105.00',
    },
    status: 'READY',
    sourceSystem: 'upload:json',
    ...extra,
  };
}

describe('companies', () => {
  it('rejects a TRN that is not 15 digits', async () => {
    await expect(
      Company.create(
        loose({ name: 'Bad TRN', trn: '12345', peppolParticipantId: PEPPOL(1), createdBy: null }),
      ),
    ).rejects.toThrow(/TRN must be exactly 15 digits/);
  });

  it('rejects a duplicate TRN and a duplicate name in any letter case', async () => {
    await makeCompany(1, 'Alpha LLC');
    await expect(makeCompany(1, 'Other LLC')).rejects.toThrow(/E11000|duplicate/i);
    await expect(makeCompany(2, 'ALPHA llc')).rejects.toThrow(/E11000|duplicate/i);
  });

  it('never returns DRC secrets in JSON', async () => {
    const company = await Company.create(
      loose({
        name: 'With secrets',
        trn: TRN(3),
        peppolParticipantId: PEPPOL(3),
        createdBy: null,
        drc: { clientId: encryptValue('client-id', ring), clientSecret: encryptValue('client-secret', ring) },
      }),
    );
    const json = JSON.stringify(company.toJSON());
    expect(json).not.toContain('client-secret');
    expect(json).not.toContain('clientSecret');
  });
});

describe('users', () => {
  it('requires a company for everyone except a superadmin', async () => {
    const company = await makeCompany(1);
    await expect(User.create(loose(piiUser('admin', null, 'no-company')))).rejects.toThrow(/needs a company/);
    await expect(User.create(loose(piiUser('superadmin', company._id, 'sa-with-company')))).rejects.toThrow(
      /must not belong to a company/,
    );
    await expect(User.create(loose(piiUser('superadmin', null, 'sa')))).resolves.toBeTruthy();
  });

  it('rejects an unknown role and a duplicate emailHash', async () => {
    const company = await makeCompany(1);
    await expect(User.create(loose({ ...piiUser('user', company._id, 'x'), role: 'root' }))).rejects.toThrow(
      /role/,
    );
    await User.create(loose(piiUser('user', company._id, 'dup')));
    await expect(User.create(loose(piiUser('user', company._id, 'dup')))).rejects.toThrow(
      /E11000|duplicate/i,
    );
  });

  it('keeps passwordHash out of queries and JSON, and stores no plain email', async () => {
    const company = await makeCompany(1);
    const created = await User.create(loose(piiUser('user', company._id, 'private')));
    const loaded = await User.findById(created._id);
    expect(loaded?.get('passwordHash')).toBeUndefined();
    expect(loaded?.get('passwordHash', null, { getters: false })).toBeUndefined();

    const withHash = await User.findById(created._id).select('+passwordHash');
    expect(withHash?.passwordHash).toBeTruthy();
    const json = JSON.stringify(withHash?.toJSON());
    expect(json).not.toContain('passwordHash');
    expect(json).not.toContain('private@example.test');
    expect(json).not.toContain('Name private');

    const raw = await mongoose.connection.db?.collection('users').findOne({ _id: created._id });
    expect(JSON.stringify(raw)).not.toContain('private@example.test');
    expect(JSON.stringify(raw)).not.toContain('Name private');
  });
});

describe('enums and validators on documents', () => {
  it('rejects an unknown status and an unknown VAT category', async () => {
    const company = await makeCompany(1);
    const owner = new mongoose.Types.ObjectId();
    await expect(
      Document.create(loose(docInput(company._id, owner, 'N-1', TRN(1), { status: 'PAID' }))),
    ).rejects.toThrow(/status/);
    const bad = docInput(company._id, owner, 'N-2', TRN(1));
    bad.lines[0]!.vatCategory = 'X';
    await expect(Document.create(loose(bad))).rejects.toThrow(/vatCategory/);
  });

  it('rejects a seller TRN that is not 15 digits and an endpoint without the 0235 scheme', async () => {
    const company = await makeCompany(1);
    const owner = new mongoose.Types.ObjectId();
    await expect(Document.create(loose(docInput(company._id, owner, 'N-3', '123')))).rejects.toThrow(/TRN/);
    const badEndpoint = docInput(company._id, owner, 'N-4', TRN(1));
    badEndpoint.seller.endpointId = '0106:1234567890';
    await expect(Document.create(loose(badEndpoint))).rejects.toThrow(/Endpoint/);
  });

  it('stores money as Decimal128', async () => {
    const company = await makeCompany(1);
    const created = await Document.create(
      loose(docInput(company._id, new mongoose.Types.ObjectId(), 'M-1', TRN(1))),
    );
    const loaded = await Document.findById(created._id);
    expect(loaded?.totals?.payable).toBeInstanceOf(mongoose.Types.Decimal128);
  });

  it('enforces the duplicate rule: same company, country, seller TRN, type and number', async () => {
    const companyA = await makeCompany(1);
    const companyB = await makeCompany(2);
    const owner = new mongoose.Types.ObjectId();
    await Document.create(loose(docInput(companyA._id, owner, 'INV-1', TRN(1))));

    const duplicate = docInput(companyA._id, owner, 'INV-1', TRN(1));
    duplicate.uuid = 'another-uuid-for-duplicate';
    await expect(Document.create(loose(duplicate))).rejects.toThrow(/E11000|duplicate/i);

    // Same number in another company is allowed.
    await expect(
      Document.create(loose(docInput(companyB._id, owner, 'INV-1', TRN(1)))),
    ).resolves.toBeTruthy();
  });

  it('enforces a unique cbc:UUID across companies', async () => {
    const companyA = await makeCompany(1);
    const companyB = await makeCompany(2);
    const owner = new mongoose.Types.ObjectId();
    await Document.create(loose(docInput(companyA._id, owner, 'U-1', TRN(1), { uuid: 'fixed-uuid' })));
    await expect(
      Document.create(loose({ ...docInput(companyB._id, owner, 'U-2', TRN(2)), uuid: 'fixed-uuid' })),
    ).rejects.toThrow(/E11000|duplicate/i);
  });

  it('refuses a batch link on an ERP document', async () => {
    const company = await makeCompany(1);
    await expect(
      Document.create(
        loose(
          docInput(company._id, new mongoose.Types.ObjectId(), 'E-1', TRN(1), {
            ownerType: 'erp',
            batchId: new mongoose.Types.ObjectId(),
          }),
        ),
      ),
    ).rejects.toThrow(/ERP documents/);
  });
});

describe('other collections', () => {
  it('ERP keys: unique keyHash and unique name per company', async () => {
    const company = await makeCompany(1);
    const hash = 'a'.repeat(64);
    await ErpSystem.create(
      loose({
        companyId: company._id,
        name: 'SAP-S4-PROD',
        keyHash: hash,
        keyPrefix: 'abcd1234',
      }),
    );
    await expect(
      ErpSystem.create(
        loose({ companyId: company._id, name: 'Other', keyHash: hash, keyPrefix: 'abcd1234' }),
      ),
    ).rejects.toThrow(/E11000|duplicate/i);
    await expect(
      ErpSystem.create(
        loose({
          companyId: company._id,
          name: 'SAP-S4-PROD',
          keyHash: 'b'.repeat(64),
          keyPrefix: 'ffff0000',
        }),
      ),
    ).rejects.toThrow(/E11000|duplicate/i);
  });

  it('DRC pushes are unique by sha256', async () => {
    const sha = 'c'.repeat(64);
    await DrcPush.create(loose({ sha256: sha, rawBodyEnc: encryptValue('<soap/>', testKeyRing()) }));
    await expect(DrcPush.create(loose({ sha256: sha, rawBodyEnc: encryptValue('<soap/>', testKeyRing()) }))).rejects.toThrow(
      /E11000|duplicate/i,
    );
  });

  it('refresh tokens have a TTL index on expiresAt', async () => {
    const indexes = await RefreshToken.collection.indexes();
    const ttl = indexes.find((index) => index.key?.expiresAt === 1);
    expect(ttl?.expireAfterSeconds).toBe(0);
  });
});

describe('audit log is append-only', () => {
  async function insertOne() {
    return AuditLog.create(
      loose({
        companyId: null,
        actor: { type: 'system', id: 'test', role: 'system' },
        action: 'seed.run',
        target: { type: 'test', id: 'x', label: 'x' },
      }),
    );
  }

  it('allows inserts', async () => {
    const entry = await insertOne();
    expect(entry._id).toBeTruthy();
  });

  it('blocks updates', async () => {
    await insertOne();
    await expect(AuditLog.updateOne({}, { $set: { action: 'seed.run' } })).rejects.toThrow(
      AuditLogImmutableError,
    );
    await expect(AuditLog.updateMany({}, { $set: { ip: '1.2.3.4' } })).rejects.toThrow(
      AuditLogImmutableError,
    );
    await expect(AuditLog.findOneAndUpdate({}, { $set: { ip: '1.2.3.4' } })).rejects.toThrow(
      AuditLogImmutableError,
    );
    await expect(AuditLog.replaceOne({}, { action: 'seed.run' })).rejects.toThrow(AuditLogImmutableError);
  });

  it('blocks deletes', async () => {
    await insertOne();
    await expect(AuditLog.deleteOne({})).rejects.toThrow(AuditLogImmutableError);
    await expect(AuditLog.deleteMany({})).rejects.toThrow(AuditLogImmutableError);
    await expect(AuditLog.findOneAndDelete({})).rejects.toThrow(AuditLogImmutableError);
    expect(await AuditLog.countDocuments({})).toBe(1);
  });

  it('blocks saving changes to an existing entry', async () => {
    const entry = await insertOne();
    entry.set('ip', '9.9.9.9');
    await expect(entry.save()).rejects.toThrow(AuditLogImmutableError);
  });
});

describe('scopedRepo merges the scope into every query', () => {
  it('a user sees only own documents; an admin sees the company; another company is invisible', async () => {
    const companyA = await makeCompany(1);
    const companyB = await makeCompany(2);
    const user1 = new mongoose.Types.ObjectId();
    const user2 = new mongoose.Types.ObjectId();
    await Document.create(
      loose([
        docInput(companyA._id, user1, 'S-1', TRN(1)),
        docInput(companyA._id, user2, 'S-2', TRN(1)),
        docInput(companyB._id, user1, 'S-3', TRN(2)),
      ]),
    );

    const asUser1 = scopedRepo(Document, {
      id: String(user1),
      role: 'user',
      companyId: String(companyA._id),
    });
    const userDocs = await asUser1.find({});
    expect(userDocs.map((d) => d.docNumber)).toEqual(['S-1']);
    expect(await asUser1.countDocuments({ docNumber: 'S-2' })).toBe(0);

    const asAdminA = scopedRepo(Document, { id: 'x', role: 'admin', companyId: String(companyA._id) });
    expect(await asAdminA.countDocuments({})).toBe(2);
    expect(await asAdminA.countDocuments({ docNumber: 'S-3' })).toBe(0);

    const asSuperadmin = scopedRepo(Document, { id: 'sa', role: 'superadmin', companyId: null });
    expect(await asSuperadmin.countDocuments({})).toBe(3);

    const agg = await asAdminA.aggregate([{ $group: { _id: null, n: { $sum: 1 } } }]);
    expect(agg[0]?.n).toBe(2);
  });

  it('a filter cannot widen the scope', async () => {
    const companyA = await makeCompany(1);
    const companyB = await makeCompany(2);
    const owner = new mongoose.Types.ObjectId();
    await Document.create(loose(docInput(companyB._id, owner, 'X-1', TRN(2))));
    const repo = scopedRepo(Document, { id: 'x', role: 'admin', companyId: String(companyA._id) });
    expect(await repo.findOne({ companyId: companyB._id })).toBeNull();
  });
});
