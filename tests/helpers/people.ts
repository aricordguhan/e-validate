// Factories for companies and users used by the auth and API tests. Data is fictional.
import argon2 from 'argon2';
import type { Types } from 'mongoose';
import { Company, User } from '../../src/models/index.js';
import { encryptValue } from '../../src/security/crypto.js';
import { emailHash, hashPassword } from '../../src/security/hashing.js';
import type { AuthSettings } from '../../src/services/authService.js';

export const TEST_PASSWORD = 'correct horse battery';

let counter = 0;

export async function makeCompany(status: 'active' | 'suspended' = 'active') {
  counter += 1;
  return Company.create({
    name: `Test Company ${counter}`,
    trn: String(100000000000000 + counter),
    peppolParticipantId: `0235:${1000000000 + counter}`,
    status,
    createdBy: null,
  });
}

export async function makeUser(
  settings: AuthSettings,
  options: {
    role: 'superadmin' | 'admin' | 'controller' | 'user';
    companyId: Types.ObjectId | null;
    email: string;
    password?: string;
    status?: 'active' | 'inactive' | 'deleted';
    passwordHash?: string;
  },
) {
  const passwordHash = options.passwordHash ?? (await hashPassword(options.password ?? TEST_PASSWORD));
  return User.create({
    role: options.role,
    companyId: options.role === 'superadmin' ? null : options.companyId,
    emailHash: emailHash(options.email, settings.emailHashPepper),
    email: encryptValue(options.email.toLowerCase(), settings.userDataKeys),
    fullName: encryptValue('Test Person', settings.userDataKeys),
    passwordHash,
    status: options.status ?? 'active',
  });
}

// An argon2 hash made with weaker parameters, to test the rehash-on-login rule.
export async function weakHash(password: string): Promise<string> {
  return argon2.hash(password, { type: argon2.argon2id, memoryCost: 4096, timeCost: 1, parallelism: 1 });
}
