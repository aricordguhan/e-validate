// Seed: the first superadmin (from env) and two fictional demo companies.
// Runs only when the users collection is empty. Everything is written in one transaction.
// All names, TRNs, TINs and e-mail addresses below are fictional (example.* domains, test numbers).
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Types } from 'mongoose';
import { fileURLToPath } from 'node:url';
import { DOCUMENT_STATUSES, type Role } from '../shared/index.js';
import { connectDb, disconnectDb, withTransaction } from '../db.js';
import { AuditLog, Batch, Company, Document, ErpSystem, User } from '../models/index.js';
import { encryptValue, type KeyRing } from '../security/crypto.js';
import {
  apiKeyHash,
  emailHash,
  generateApiKey,
  generatePassword,
  hashPassword,
  MIN_PASSWORD_LENGTH,
  normalizeEmail,
} from '../security/hashing.js';

export interface SeedInput {
  superadminEmail: string;
  superadminPassword: string;
  emailHashPepper: string;
  apiKeyPepper: string;
  keyRing: KeyRing;
}

export interface DemoCredential {
  company: string;
  role: Role;
  email: string;
  password: string;
}

export interface DemoApiKey {
  company: string;
  system: string;
  key: string;
}

export interface SeedResult {
  seeded: boolean;
  credentials: DemoCredential[];
  apiKeys: DemoApiKey[];
}

interface DemoCompany {
  key: 'a' | 'b';
  name: string;
  trn: string;
  tin: string;
  domain: string;
  buyerTrn: string;
  buyerName: string;
}

const DEMO_COMPANIES: DemoCompany[] = [
  {
    key: 'a',
    name: 'Demo Trading A LLC',
    trn: '100000000000001',
    tin: '1000000001',
    domain: 'demo-a.example',
    buyerTrn: '100000000000011',
    buyerName: 'Sample Buyer One LLC',
  },
  {
    key: 'b',
    name: 'Demo Logistics B LLC',
    trn: '100000000000002',
    tin: '1000000002',
    domain: 'demo-b.example',
    buyerTrn: '100000000000012',
    buyerName: 'Sample Buyer Two LLC',
  },
];

const DEMO_USERS: { local: string; role: Role; fullName: string }[] = [
  { local: 'admin', role: 'admin', fullName: 'Demo Company Admin' },
  { local: 'controller', role: 'controller', fullName: 'Demo Controller' },
  { local: 'user1', role: 'user', fullName: 'Demo User One' },
  { local: 'user2', role: 'user', fullName: 'Demo User Two' },
];

const ERP_SYSTEM_NAME = 'SAP-S4-DEMO';

// Demo document statuses, cycled over the documents of each company.
const DEMO_STATUSES = DOCUMENT_STATUSES;

// Builds a UUID-shaped value from a hash, so cbc:UUID is deterministic for the demo data.
function demoUuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function isEntryPoint(moduleUrl: string, argv1: string | undefined): boolean {
  return argv1 !== undefined && fileURLToPath(moduleUrl) === path.resolve(argv1);
}

export async function runSeed(input: SeedInput): Promise<SeedResult> {
  const existingUsers = await User.countDocuments({});
  if (existingUsers > 0) {
    return { seeded: false, credentials: [], apiKeys: [] };
  }

  validateSuperadmin(input.superadminEmail, input.superadminPassword);
  const superadminPasswordHash = await hashPassword(input.superadminPassword);
  const credentials: DemoCredential[] = [];
  const apiKeys: DemoApiKey[] = [];

  // Hash demo passwords before the transaction so the transaction stays short.
  const demoPlans = await Promise.all(
    DEMO_COMPANIES.map(async (company) => ({
      company,
      users: await Promise.all(
        DEMO_USERS.map(async (user) => {
          const password = generatePassword();
          return {
            ...user,
            email: `${user.local}@${company.domain}`,
            password,
            passwordHash: await hashPassword(password),
          };
        }),
      ),
    })),
  );

  await withTransaction(async (session) => {
    const [superadmin] = await User.create(
      [
        {
          role: 'superadmin',
          companyId: null,
          emailHash: emailHash(input.superadminEmail, input.emailHashPepper),
          email: encryptValue(normalizeEmail(input.superadminEmail), input.keyRing),
          fullName: encryptValue('Super Administrator', input.keyRing),
          passwordHash: superadminPasswordHash,
          status: 'active',
          mustChangePassword: false,
        },
      ],
      { session },
    );
    if (!superadmin) throw new Error('superadmin was not created');

    for (const plan of demoPlans) {
      const company = plan.company;
      const [created] = await Company.create(
        [
          {
            name: company.name,
            trn: company.trn,
            country: 'AE',
            status: 'active',
            peppolParticipantId: `0235:${company.tin}`,
            createdBy: superadmin._id,
          },
        ],
        { session },
      );
      if (!created) throw new Error('company was not created');

      const usersByLocal = new Map<string, Types.ObjectId>();
      for (const user of plan.users) {
        const [doc] = await User.create(
          [
            {
              role: user.role,
              companyId: created._id,
              emailHash: emailHash(user.email, input.emailHashPepper),
              email: encryptValue(user.email, input.keyRing),
              fullName: encryptValue(user.fullName, input.keyRing),
              passwordHash: user.passwordHash,
              status: 'active',
              mustChangePassword: true,
              createdBy: superadmin._id,
            },
          ],
          { session },
        );
        if (!doc) throw new Error('user was not created');
        usersByLocal.set(user.local, doc._id);
        credentials.push({
          company: company.name,
          role: user.role,
          email: user.email,
          password: user.password,
        });
      }

      const generated = generateApiKey();
      const [erp] = await ErpSystem.create(
        [
          {
            companyId: created._id,
            name: ERP_SYSTEM_NAME,
            keyHash: apiKeyHash(generated.key, input.apiKeyPepper),
            keyPrefix: generated.prefix,
            status: 'active',
            createdBy: superadmin._id,
          },
        ],
        { session },
      );
      if (!erp) throw new Error('ERP system was not created');
      apiKeys.push({ company: company.name, system: ERP_SYSTEM_NAME, key: generated.key });

      const user1 = usersByLocal.get('user1');
      const user2 = usersByLocal.get('user2');
      if (!user1 || !user2) throw new Error('demo users missing');

      const [batch] = await Batch.create(
        [
          {
            companyId: created._id,
            ownerId: user1,
            ownerType: 'user' as const,
            fileName: 'demo-invoices.json',
            fileSize: 1024,
            sha256: createHash('sha256').update(`${company.key}-demo-batch`).digest('hex'),
            format: 'json' as const,
            counts: { total: 4, ready: 2, failed: 2, replaced: 0, duplicates: 0 },
            status: 'imported' as const,
          },
        ],
        { session },
      );
      if (!batch) throw new Error('batch was not created');

      // Eight documents per company: every status, split between user1, user2 and the ERP system.
      const documents = DEMO_STATUSES.map((status, index) => {
        const fromErp = index % 3 === 2;
        const owner = fromErp ? erp : index % 2 === 0 ? user1 : user2;
        return demoDocument({
          companyId: created._id,
          ownerId: owner._id,
          ownerType: fromErp ? 'erp' : 'user',
          batchId: fromErp ? null : batch._id,
          sourceSystem: fromErp ? `erp:${ERP_SYSTEM_NAME}` : 'upload:json',
          company,
          index,
          status,
        });
      });
      await Document.create(documents, { session, ordered: true });

      await AuditLog.create(
        [
          {
            companyId: created._id,
            actor: { type: 'system', id: 'seed', role: 'system' },
            action: 'company.create',
            target: { type: 'company', id: String(created._id), label: company.name },
            details: { demo: true },
          },
        ],
        { session },
      );
    }
  });

  return { seeded: true, credentials, apiKeys };
}

function validateSuperadmin(email: string, password: string): void {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('SUPERADMIN_INITIAL_EMAIL must be a valid e-mail address.');
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`SUPERADMIN_INITIAL_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
}

interface DemoDocumentInput {
  companyId: Types.ObjectId;
  ownerId: Types.ObjectId;
  ownerType: 'user' | 'erp';
  batchId: Types.ObjectId | null;
  sourceSystem: string;
  company: DemoCompany;
  index: number;
  status: (typeof DOCUMENT_STATUSES)[number];
}

function demoDocument(input: DemoDocumentInput) {
  const docNumber = `DEMO-${input.company.key.toUpperCase()}-${String(input.index + 1).padStart(4, '0')}`;
  const unitPrice = 100 + input.index * 10;
  const lineNet = 2 * unitPrice;
  const vat = Math.round(lineNet * 5) / 100;
  const isFinal = input.status === 'ACCEPTED' || input.status === 'REJECTED';
  const isDiscarded = input.status === 'DISCARDED';

  return {
    companyId: input.companyId,
    ownerId: input.ownerId,
    ownerType: input.ownerType,
    country: 'AE' as const,
    docType: input.index === 7 ? ('creditNote' as const) : ('invoice' as const),
    docNumber,
    uuid: demoUuid(`${String(input.companyId)}|AE|${input.company.trn}|${docNumber}`),
    issueDate: new Date(),
    issueTime: '10:30:00',
    currency: 'AED',
    seller: {
      name: input.company.name,
      trn: input.company.trn,
      endpointId: `0235:${input.company.tin}`,
      legalId: input.company.tin,
      legalIdType: 'TL' as const,
      emirate: 'DXB' as const,
      address: { city: 'Dubai', countryCode: 'AE' },
    },
    buyer: {
      name: input.company.buyerName,
      trn: input.company.buyerTrn,
      address: { city: 'Abu Dhabi', countryCode: 'AE' },
      emirate: 'AUH' as const,
    },
    lines: [
      {
        lineNo: 1,
        description: 'Demo service line',
        quantity: 2,
        unitCode: 'EA',
        unitPrice,
        vatCategory: 'S' as const,
        vatRate: 5,
        lineNet,
      },
    ],
    totals: {
      lineExtension: lineNet,
      taxExclusive: lineNet,
      vatTotal: vat,
      taxInclusive: lineNet + vat,
      payable: lineNet + vat,
      vatBreakdown: [{ category: 'S', rate: 5, taxable: lineNet, tax: vat }],
    },
    status: input.status,
    sourceSystem: input.sourceSystem,
    batchId: input.batchId,
    validation: [],
    ftaVerdict:
      input.status === 'ACCEPTED' ? ('AP' as const) : input.status === 'REJECTED' ? ('RE' as const) : null,
    lockedAt: isFinal ? new Date() : undefined,
    discardedAt: isDiscarded ? new Date() : undefined,
  };
}

// Command line: npm run seed (reads backend/.env). Prints demo logins and API keys once.
async function main(): Promise<void> {
  const { loadConfig } = await import('../config.js');
  const config = loadConfig();
  await connectDb(config.MONGODB_URI);
  try {
    const result = await runSeed({
      superadminEmail: config.SUPERADMIN_INITIAL_EMAIL,
      superadminPassword: config.SUPERADMIN_INITIAL_PASSWORD,
      emailHashPepper: config.EMAIL_HASH_PEPPER,
      apiKeyPepper: config.API_KEY_PEPPER,
      keyRing: config.userDataKeys,
    });
    if (!result.seeded) {
      process.stdout.write('The database already has users. Nothing was seeded.\n');
      return;
    }
    const lines = [
      'Seeded the database.',
      'Demo logins (shown ONCE, demo data only, change them before real use):',
      ...result.credentials.map((c) => `  ${c.company} | ${c.role} | ${c.email} | ${c.password}`),
      'ERP API keys (shown ONCE; the database keeps only a keyed hash):',
      ...result.apiKeys.map((k) => `  ${k.company} | ${k.system} | ${k.key}`),
      '',
    ];
    process.stdout.write(lines.join('\n'));
  } finally {
    await disconnectDb();
  }
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  main().catch((err: unknown) => {
    process.stderr.write(`Seed failed: ${err instanceof Error ? err.message : 'unknown error'}\n`);
    process.exit(1);
  });
}
