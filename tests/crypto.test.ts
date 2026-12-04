import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DecryptionError,
  decryptValue,
  encryptValue,
  needsReencrypt,
  parseKeyRing,
} from '../src/security/crypto.js';
import { testKeyRing } from './helpers/testDb.js';

const key = (): string => randomBytes(32).toString('base64');

describe('AES-256-GCM value encryption', () => {
  it('round-trips a value and stores no plain text', () => {
    const ring = testKeyRing();
    const stored = encryptValue('Layla Hassan', ring);
    expect(JSON.stringify(stored)).not.toContain('Layla');
    expect(stored.v).toBe(1);
    expect(decryptValue(stored, ring)).toBe('Layla Hassan');
  });

  it('uses a new random IV for every value', () => {
    const ring = testKeyRing();
    const a = encryptValue('same text', ring);
    const b = encryptValue('same text', ring);
    expect(a.iv).not.toBe(b.iv);
    expect(a.data).not.toBe(b.data);
    expect(Buffer.from(a.iv, 'base64')).toHaveLength(12);
  });

  it('fails with a generic error when the ciphertext is tampered with', () => {
    const ring = testKeyRing();
    const stored = encryptValue('secret-value', ring);
    const flipped = Buffer.from(stored.data, 'base64');
    flipped[0] = (flipped[0] ?? 0) ^ 0xff;
    let message = '';
    try {
      decryptValue({ ...stored, data: flipped.toString('base64') }, ring);
    } catch (err) {
      expect(err).toBeInstanceOf(DecryptionError);
      message = err instanceof Error ? err.message : '';
    }
    expect(message).not.toContain('secret-value');
    expect(message).toMatch(/Decryption failed/);
  });

  it('fails when the auth tag is wrong', () => {
    const ring = testKeyRing();
    const stored = encryptValue('x', ring);
    expect(() => decryptValue({ ...stored, tag: randomBytes(16).toString('base64') }, ring)).toThrow(
      DecryptionError,
    );
  });

  it('decrypts values made with an older key listed in USER_DATA_KEYS_OLD', () => {
    const oldKey = key();
    const oldRing = parseKeyRing({ currentVersion: 1, currentKeyBase64: oldKey, oldKeys: '' });
    const stored = encryptValue('before rotation', oldRing);

    const newRing = parseKeyRing({ currentVersion: 2, currentKeyBase64: key(), oldKeys: `1:${oldKey}` });
    expect(decryptValue(stored, newRing)).toBe('before rotation');
    expect(needsReencrypt(stored, newRing)).toBe(true);
    expect(needsReencrypt(encryptValue('after', newRing), newRing)).toBe(false);
  });

  it('refuses a value whose key version is unknown', () => {
    const ring = testKeyRing();
    const stored = encryptValue('x', ring);
    expect(() => decryptValue({ ...stored, v: 9 }, ring)).toThrow(DecryptionError);
  });
});

describe('parseKeyRing', () => {
  it('rejects a key that is not 32 bytes', () => {
    expect(() => parseKeyRing({ currentVersion: 1, currentKeyBase64: 'c2hvcnQ=', oldKeys: '' })).toThrow(
      /32 bytes/,
    );
  });

  it('rejects a malformed old-key entry', () => {
    expect(() => parseKeyRing({ currentVersion: 1, currentKeyBase64: key(), oldKeys: 'no-colon' })).toThrow(
      /version:base64key/,
    );
  });
});
