// The only place personal data is decrypted for a response. Callers must already have checked who may see it.
import { decryptValue, type EncryptedValue, type KeyRing } from '../security/crypto.js';

export interface UserRecord {
  _id: { toString(): string };
  role: string;
  companyId: { toString(): string } | null;
  status: string;
  email: EncryptedValue;
  fullName: EncryptedValue;
  mustChangePassword: boolean;
  lastLoginAt?: Date | null;
}

export interface PublicUser {
  id: string;
  role: string;
  companyId: string | null;
  status: string;
  email: string;
  fullName: string;
  mustChangePassword: boolean;
  lastLoginAt: string | null;
}

export function toPublicUser(user: UserRecord, keyRing: KeyRing): PublicUser {
  return {
    id: user._id.toString(),
    role: user.role,
    companyId: user.companyId ? user.companyId.toString() : null,
    status: user.status,
    email: decryptValue(user.email, keyRing),
    fullName: decryptValue(user.fullName, keyRing),
    mustChangePassword: user.mustChangePassword,
    lastLoginAt: user.lastLoginAt ? user.lastLoginAt.toISOString() : null,
  };
}

// Display names for the users a list refers to (e.g. the uploader of each batch).
export function fullNamesById(users: Pick<UserRecord, '_id' | 'fullName'>[], keyRing: KeyRing): Map<string, string> {
  return new Map(users.map((user) => [user._id.toString(), decryptValue(user.fullName, keyRing)]));
}
