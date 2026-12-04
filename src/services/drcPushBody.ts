// Sealing of stored SAP DRC bodies. The only place a push body is encrypted or decrypted.
import { decryptValue, encryptValue, type EncryptedValue, type KeyRing } from '../security/crypto.js';

// The same limit as the intake (express.raw in routes/drcPush.ts): a stored body is never larger than a received one.
export const MAX_PUSH_BODY_BYTES = 5 * 1024 * 1024;

export interface SealedPushBody {
  enc: EncryptedValue;
  bytes: number;
}

export function sealPushBody(raw: string, keys: KeyRing): SealedPushBody {
  const bytes = Buffer.byteLength(raw, 'utf8');
  if (bytes > MAX_PUSH_BODY_BYTES) throw new Error('push body is larger than the stored limit');
  return { enc: encryptValue(raw, keys), bytes };
}

// Throws (DecryptionError or a GCM failure) when the stored value was altered or the key is unknown.
export function openPushBody(enc: EncryptedValue, keys: KeyRing): string {
  return decryptValue(enc, keys);
}
