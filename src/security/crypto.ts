// AES-256-GCM for personal data and DRC secrets. The only module that encrypts or decrypts.
// Stored form: { v, iv, tag, data }, all base64, a new random 12-byte IV for every value.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export interface EncryptedValue {
  v: number;
  iv: string;
  tag: string;
  data: string;
}

export interface KeyRing {
  currentVersion: number;
  keys: Map<number, Buffer>;
}

const IV_BYTES = 12;
const KEY_BYTES = 32;

export class DecryptionError extends Error {
  constructor() {
    // Deliberately generic: never include the value or key material.
    super('Decryption failed: the value is corrupt or the key is unknown.');
    this.name = 'DecryptionError';
  }
}

// Parses the key ring. oldKeys is "version:base64key" entries separated by commas (may be empty).
export function parseKeyRing(input: {
  currentVersion: number;
  currentKeyBase64: string;
  oldKeys: string;
}): KeyRing {
  const keys = new Map<number, Buffer>();
  keys.set(input.currentVersion, decodeKey(input.currentKeyBase64));

  for (const entry of input.oldKeys
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)) {
    const separator = entry.indexOf(':');
    const version = Number(entry.slice(0, separator));
    if (separator < 1 || !Number.isInteger(version) || version < 1) {
      throw new Error('entries must look like "version:base64key"');
    }
    if (keys.has(version)) {
      throw new Error(`key version ${version} is listed twice`);
    }
    keys.set(version, decodeKey(entry.slice(separator + 1)));
  }

  return { currentVersion: input.currentVersion, keys };
}

function decodeKey(base64: string): Buffer {
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length !== KEY_BYTES) {
    throw new Error('keys must be 32 bytes encoded as base64');
  }
  return bytes;
}

export function encryptValue(plaintext: string, ring: KeyRing): EncryptedValue {
  const key = ring.keys.get(ring.currentVersion);
  if (!key) throw new Error('current key is missing from the key ring');

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    v: ring.currentVersion,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

export function decryptValue(value: EncryptedValue, ring: KeyRing): string {
  const key = ring.keys.get(value.v);
  if (!key) throw new DecryptionError();

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(value.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(value.tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(value.data, 'base64')), decipher.final()]);
    return plain.toString('utf8');
  } catch {
    // A failed GCM tag check means tampering or the wrong key. Never say which value.
    throw new DecryptionError();
  }
}

// True when a stored value was encrypted with a key that is not the current one (re-encrypt on next save).
export function needsReencrypt(value: EncryptedValue, ring: KeyRing): boolean {
  return value.v !== ring.currentVersion;
}
