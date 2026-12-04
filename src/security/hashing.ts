// One-way hashes: argon2id for passwords, HMAC-SHA256 with a server pepper for lookups and API keys.
import argon2 from 'argon2';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Parameters from AGENTS.md (argon2id: memoryCost 19456, timeCost 2, parallelism 1).
const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
} as const;

export const MIN_PASSWORD_LENGTH = 12;

export async function hashPassword(plain: string): Promise<string> {
  return argon2.hash(plain, ARGON2_OPTIONS);
}

export async function verifyPassword(hash: string, plain: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, plain);
  } catch {
    // A malformed stored hash must not reveal anything: treat as a failed check.
    return false;
  }
}

// True when the stored hash was made with other parameters and should be re-hashed at the next login.
export async function passwordNeedsRehash(hash: string): Promise<boolean> {
  return argon2.needsRehash(hash, ARGON2_OPTIONS);
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

// Login lookup key: HMAC-SHA256(lowercase(email), EMAIL_HASH_PEPPER), hex.
export function emailHash(email: string, pepper: string): string {
  return createHmac('sha256', pepper).update(normalizeEmail(email)).digest('hex');
}

// API keys are stored only as HMAC-SHA256(key, API_KEY_PEPPER), hex.
export function apiKeyHash(key: string, pepper: string): string {
  return createHmac('sha256', pepper).update(key).digest('hex');
}

// Refresh tokens and other high-entropy tokens: plain SHA-256, hex.
export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

// ERP API key: ecm_<8-char prefix>_<32 random bytes, base64url>. Shown once; only its HMAC is stored.
export function generateApiKey(): { key: string; prefix: string } {
  const prefix = randomBytes(4).toString('hex');
  return { key: `ecm_${prefix}_${randomBytes(32).toString('base64url')}`, prefix };
}

// Random one-time password for demo accounts (16 characters).
export function generatePassword(): string {
  return randomBytes(12).toString('base64url');
}
