// Local server for the browser tests (and manual demos): an in-memory MongoDB replica set, known accounts,
// a local SAP DRC mock, and the submit worker running. Development only. It uses fixed values on purpose and is
// never started in production.
//   npm run e2e:server            (API on port 4010, DRC mock on port 4011)
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { Types } from 'mongoose';
import { createApp } from '../app.js';
import { connectDb, disconnectDb } from '../db.js';
import { Company, User } from '../models/index.js';
import { encryptValue, parseKeyRing } from '../security/crypto.js';
import { emailHash, hashPassword } from '../security/hashing.js';
import { createLogger } from '../utils/logger.js';
import type { AuthSettings } from '../services/authService.js';
import type { DrcRuntime } from '../drc/runtime.js';
import { createMockDrc, listenMock } from '../drc/mockDrc.js';
import { startSubmitWorker } from '../workers/submitWorker.js';

export const E2E_PASSWORD = 'correct horse battery 1';
export const E2E_PUSH_TOKEN = 'e2e-only-push-token-that-is-long-enough-0123456789';
export const E2E_SYSTEM_ID = 'EDOCAPP';
const API_PORT = 4010;
const DRC_PORT = 4011;
const CLIENT_ID = 'e2e-client';
const CLIENT_SECRET = 'e2e-secret';

const logger = createLogger('warn');
const keys = parseKeyRing({
  currentVersion: 1,
  currentKeyBase64: Buffer.alloc(32, 7).toString('base64'),
  oldKeys: '',
});
// --cross-site: the browser app runs on another site (localhost:5173 against 127.0.0.1:4010), as in production.
// Cookies are then Secure and SameSite=None, and only the app's origin may call the API.
const CROSS_SITE = process.argv.includes('--cross-site');
const APP_ORIGIN = 'http://localhost:5173';
const settings: AuthSettings = {
  jwtSecret: 'e2e-only-jwt-secret-that-is-long-enough-to-sign',
  jwtIssuer: 'ecm-api',
  jwtAudience: 'ecm-web',
  cookieSecure: CROSS_SITE,
  cookieSameSite: CROSS_SITE ? 'none' : 'strict',
  // The browser suite signs in as the same few accounts many times in one run; this server is for tests only.
  loginMaxAttempts: 1000,
  emailHashPepper: 'e2e-only-email-pepper-that-is-long-enough',
  apiKeyPepper: 'e2e-only-api-key-pepper-that-is-long-enough',
  userDataKeys: keys,
};

async function person(
  role: 'superadmin' | 'admin' | 'controller' | 'user',
  companyId: Types.ObjectId | null,
  email: string,
  fullName: string,
) {
  await User.create({
    role,
    companyId: role === 'superadmin' ? null : companyId,
    emailHash: emailHash(email, settings.emailHashPepper),
    email: encryptValue(email.toLowerCase(), keys),
    fullName: encryptValue(fullName, keys),
    passwordHash: await hashPassword(E2E_PASSWORD),
    status: 'active',
  });
}

export async function seedE2e(drcBaseUrl: string): Promise<void> {
  const drc = {
    baseUrl: drcBaseUrl,
    tokenUrl: `${drcBaseUrl}/oauth/token`,
    clientId: encryptValue(CLIENT_ID, keys),
    clientSecret: encryptValue(CLIENT_SECRET, keys),
    autoSubmit: false,
  };
  const alpha = await Company.create({
    name: 'Alpha Trading LLC',
    trn: '100000000000001',
    country: 'AE',
    peppolParticipantId: '0235:1000000001',
    status: 'active',
    createdBy: null,
    drc,
  });
  const beta = await Company.create({
    name: 'Beta Foods LLC',
    trn: '100000000000002',
    country: 'AE',
    peppolParticipantId: '0235:1000000002',
    status: 'active',
    createdBy: null,
  });
  await person('superadmin', null, 'super@e2e.example', 'Super Admin');
  await person('admin', alpha._id, 'admin@alpha.example', 'Alpha Admin');
  await person('controller', alpha._id, 'controller@alpha.example', 'Alpha Controller');
  await person('user', alpha._id, 'user1@alpha.example', 'Alpha User One');
  await person('user', alpha._id, 'user2@alpha.example', 'Alpha User Two');
  await person('user', alpha._id, 'fixer@alpha.example', 'Alpha Fixer');
  await person('user', alpha._id, 'excel@alpha.example', 'Alpha Excel');
  await person('user', alpha._id, 'loader@alpha.example', 'Alpha Loader');
  await person('admin', beta._id, 'admin@beta.example', 'Beta Admin');
}

async function main(): Promise<void> {
  const mock = createMockDrc({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const drcServer = await listenMock(mock, DRC_PORT);
  const replset = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await connectDb(replset.getUri());
  await seedE2e(drcServer.baseUrl);

  const runtime: DrcRuntime = {
    pushToken: E2E_PUSH_TOKEN,
    pushSystemIds: [E2E_SYSTEM_ID],
    pushUser: '',
    pushPassword: '',
    uuidMode: 'hash',
    submitPath: '/cxf/PeppolSendDocumentTest',
    fallback: {},
  };
  const app = createApp({ logger, settings, drc: runtime, corsOrigins: CROSS_SITE ? [APP_ORIGIN] : [] });
  const stopWorker = startSubmitWorker({ runtime, keys, logger }, 500);
  const server = app.listen(API_PORT, '127.0.0.1', () => {
    process.stdout.write(`e2e API ready on http://127.0.0.1:${API_PORT} (DRC mock on ${DRC_PORT})\n`);
  });
  const stop = async () => {
    await stopWorker();
    server.close();
    drcServer.server.close();
    await disconnectDb();
    await replset.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
}

void main();
