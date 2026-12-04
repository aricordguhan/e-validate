// Resets the superadmin's password (npm run reset:superadmin). Reads MONGODB_URI and NEW_PASSWORD from the
// environment. Neither value is ever printed. On success it prints only "password updated".
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.js';
import { connectDb, disconnectDb } from '../db.js';
import { RefreshToken, User } from '../models/index.js';
import { hashPassword, MIN_PASSWORD_LENGTH } from '../security/hashing.js';

// Same hashing as login and password change (argon2id, same parameters). The app has no separate password pepper.
export async function resetSuperadminPassword(newPassword: string): Promise<void> {
  const superadmins = await User.find({ role: 'superadmin' }).select('_id').lean();
  if (superadmins.length !== 1) {
    throw new Error(`expected exactly one superadmin, found ${superadmins.length}`);
  }
  const userId = superadmins[0]!._id;

  const passwordHash = await hashPassword(newPassword);
  // tokenVersion bump ends every access token; revoking the refresh tokens ends every session, as a password change does.
  await User.updateOne(
    { _id: userId },
    { $set: { passwordHash, mustChangePassword: false }, $inc: { tokenVersion: 1 } },
  );
  await RefreshToken.updateMany({ userId, revokedAt: null }, { $set: { revokedAt: new Date() } });
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (config.NEW_PASSWORD.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`NEW_PASSWORD is missing or shorter than ${MIN_PASSWORD_LENGTH} characters`);
  }

  await connectDb(config.MONGODB_URI);
  try {
    await resetSuperadminPassword(config.NEW_PASSWORD);
  } finally {
    await disconnectDb();
  }
  process.stdout.write('password updated\n');
}

// Runs only as the entry point, so the function above can be imported (tests) without touching the database.
const entry = process.argv[1];
if (entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    // Error messages here never contain the password.
    process.stderr.write(`Reset failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
