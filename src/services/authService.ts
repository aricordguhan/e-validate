// Sign-in, sessions and password change. Routes call these functions and set cookies; no logic lives in routes.
import type { Types } from 'mongoose';
import { Company, RefreshToken, User } from '../models/index.js';
import type { KeyRing } from '../security/crypto.js';
import {
  emailHash,
  hashPassword,
  MIN_PASSWORD_LENGTH,
  passwordNeedsRehash,
  sha256Hex,
  verifyPassword,
} from '../security/hashing.js';
import {
  newFamilyId,
  newRefreshToken,
  REFRESH_TOKEN_TTL_MS,
  signAccessToken,
  verifyAccessToken,
  type JwtSettings,
} from '../security/tokens.js';
import { HttpError } from '../utils/errors.js';
import { writeAudit } from './auditService.js';
import { toPublicUser, type PublicUser, type UserRecord } from './userService.js';

export interface AuthSettings extends JwtSettings {
  cookieSecure: boolean;
  // 'none' only with CORS_ORIGIN set and cookieSecure true (see security/cookies.ts). Default 'strict'.
  cookieSameSite?: 'strict' | 'none';
  // Failed-and-tried sign-ins allowed per 15 minutes and client. Default 5 (AGENTS.md). Only the e2e server raises it.
  loginMaxAttempts?: number;
  emailHashPepper: string;
  apiKeyPepper: string;
  userDataKeys: KeyRing;
}

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
}

export interface RequestContext {
  ip?: string;
  userAgent?: string;
}

const GENERIC_LOGIN_FAILURE = new HttpError(401, 'invalid_credentials', 'Email or password is incorrect.');

// A valid argon2 hash of a random value. Checking against it on unknown e-mails keeps response time similar.
let dummyHashPromise: Promise<string> | null = null;
function dummyHash(): Promise<string> {
  dummyHashPromise ??= hashPassword('dummy-password-for-timing-only');
  return dummyHashPromise;
}

interface SessionUser {
  _id: Types.ObjectId;
  role: string;
  companyId: Types.ObjectId | null;
  tokenVersion: number;
}

async function issueSession(
  user: SessionUser,
  settings: AuthSettings,
  familyId: string,
  context: RequestContext,
): Promise<SessionTokens> {
  const refreshToken = newRefreshToken();
  await RefreshToken.create({
    userId: user._id,
    companyId: user.companyId,
    tokenHash: sha256Hex(refreshToken),
    familyId,
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
    ip: context.ip,
    userAgent: context.userAgent?.slice(0, 300),
  });
  const accessToken = signAccessToken(
    {
      sub: String(user._id),
      role: user.role as 'user',
      cid: user.companyId ? String(user.companyId) : null,
      tv: user.tokenVersion,
      fam: familyId,
    },
    settings,
  );
  return { accessToken, refreshToken };
}

export async function login(
  settings: AuthSettings,
  input: { email: string; password: string },
  context: RequestContext,
): Promise<{ user: PublicUser; tokens: SessionTokens }> {
  const user = await User.findOne({ emailHash: emailHash(input.email, settings.emailHashPepper) }).select(
    '+passwordHash',
  );

  if (!user) {
    await verifyPassword(await dummyHash(), input.password);
    await writeAudit({
      companyId: null,
      actor: { type: 'user', id: 'anonymous' },
      action: 'auth.login_failed',
      details: { reason: 'unknown_account' },
      ip: context.ip,
    });
    throw GENERIC_LOGIN_FAILURE;
  }

  const passwordOk = await verifyPassword(user.passwordHash, input.password);
  if (!passwordOk || user.status !== 'active') {
    await writeAudit({
      companyId: user.companyId ? String(user.companyId) : null,
      ownerId: String(user._id),
      actor: { type: 'user', id: String(user._id), role: user.role as 'user' },
      action: 'auth.login_failed',
      details: { reason: passwordOk ? 'inactive' : 'wrong_password' },
      ip: context.ip,
    });
    throw GENERIC_LOGIN_FAILURE;
  }

  if (user.companyId && user.role !== 'superadmin') {
    const company = await Company.findById(user.companyId).select('status').lean();
    if (!company || company.status === 'suspended') {
      throw new HttpError(403, 'company_suspended', 'This company is suspended.');
    }
  }

  // Older hashes (other parameters) are upgraded while we still hold the plain password.
  if (await passwordNeedsRehash(user.passwordHash)) {
    user.passwordHash = await hashPassword(input.password);
  }
  user.lastLoginAt = new Date();
  await user.save();

  const tokens = await issueSession(
    { _id: user._id, role: user.role, companyId: user.companyId ?? null, tokenVersion: user.tokenVersion },
    settings,
    newFamilyId(),
    context,
  );
  await writeAudit({
    companyId: user.companyId ? String(user.companyId) : null,
    ownerId: String(user._id),
    actor: { type: 'user', id: String(user._id), role: user.role as 'user' },
    action: 'auth.login',
    ip: context.ip,
  });
  return { user: toPublicUser(user as unknown as UserRecord, settings.userDataKeys), tokens };
}

// Rotates the refresh token. A token that was already used or revoked means it was copied: every session
// of that user ends, and the user must sign in again.
export async function refresh(
  settings: AuthSettings,
  refreshToken: string,
  context: RequestContext,
): Promise<SessionTokens> {
  const sessionExpired = new HttpError(
    401,
    'session_invalid',
    'Your session has ended. Please sign in again.',
  );
  const tokenHash = sha256Hex(refreshToken);

  // Atomic claim: only one request can turn an active token into a revoked one.
  const claimed = await RefreshToken.findOneAndUpdate(
    { tokenHash, revokedAt: null },
    { $set: { revokedAt: new Date() } },
  );
  if (!claimed) {
    const used = await RefreshToken.findOne({ tokenHash }).lean();
    if (used) {
      await revokeAllSessions(String(used.userId));
      await writeAudit({
        companyId: used.companyId ? String(used.companyId) : null,
        ownerId: String(used.userId),
        actor: { type: 'user', id: String(used.userId) },
        action: 'auth.refresh_reuse',
        details: { action: 'all_sessions_revoked' },
        ip: context.ip,
      });
    }
    throw sessionExpired;
  }
  if (claimed.expiresAt.getTime() < Date.now()) throw sessionExpired;

  const user = await User.findById(claimed.userId).lean();
  if (!user || user.status !== 'active') throw sessionExpired;
  if (user.companyId && user.role !== 'superadmin') {
    const company = await Company.findById(user.companyId).select('status').lean();
    if (!company || company.status === 'suspended') {
      throw new HttpError(403, 'company_suspended', 'This company is suspended.');
    }
  }

  const tokens = await issueSession(
    { _id: user._id, role: user.role, companyId: user.companyId ?? null, tokenVersion: user.tokenVersion },
    settings,
    claimed.familyId,
    context,
  );
  await RefreshToken.updateOne(
    { _id: claimed._id },
    { $set: { replacedByHash: sha256Hex(tokens.refreshToken) } },
  );
  return tokens;
}

export async function revokeAllSessions(userId: string): Promise<void> {
  await User.updateOne({ _id: userId }, { $inc: { tokenVersion: 1 } });
  await RefreshToken.updateMany({ userId, revokedAt: null }, { $set: { revokedAt: new Date() } });
}

// Ends the session in the access token (even if that token has expired). Always succeeds for the caller.
export async function logout(settings: AuthSettings, accessToken: string | null, context: RequestContext) {
  if (!accessToken) return;
  let claims;
  try {
    claims = verifyAccessToken(accessToken, settings, { ignoreExpiration: true });
  } catch {
    return;
  }
  await RefreshToken.updateMany(
    { userId: claims.sub, familyId: claims.fam, revokedAt: null },
    { $set: { revokedAt: new Date() } },
  );
  await writeAudit({
    companyId: claims.cid,
    ownerId: claims.sub,
    actor: { type: 'user', id: claims.sub, role: claims.role },
    action: 'auth.logout',
    ip: context.ip,
  });
}

export async function logoutAll(
  settings: AuthSettings,
  userId: string,
  context: RequestContext,
): Promise<void> {
  await revokeAllSessions(userId);
  const user = await User.findById(userId).select('companyId role').lean();
  await writeAudit({
    companyId: user?.companyId ? String(user.companyId) : null,
    ownerId: userId,
    actor: { type: 'user', id: userId, role: user?.role as 'user' },
    action: 'auth.logout_all',
    ip: context.ip,
  });
  void settings;
}

export async function currentUser(settings: AuthSettings, userId: string): Promise<PublicUser> {
  const user = await User.findById(userId).lean();
  if (!user) throw new HttpError(401, 'session_invalid', 'Your session has ended. Please sign in again.');
  return toPublicUser(user as unknown as UserRecord, settings.userDataKeys);
}

export async function changePassword(
  settings: AuthSettings,
  userId: string,
  input: { currentPassword: string; newPassword: string },
  context: RequestContext,
): Promise<SessionTokens> {
  if (input.newPassword.length < MIN_PASSWORD_LENGTH) {
    throw new HttpError(
      400,
      'validation_failed',
      `The new password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
    );
  }
  const user = await User.findById(userId).select('+passwordHash');
  if (!user) throw new HttpError(401, 'session_invalid', 'Your session has ended. Please sign in again.');
  if (!(await verifyPassword(user.passwordHash, input.currentPassword))) {
    throw new HttpError(403, 'wrong_password', 'The current password is incorrect.');
  }

  user.passwordHash = await hashPassword(input.newPassword);
  user.mustChangePassword = false;
  await user.save();
  // Every other session ends: tokenVersion bumps and all refresh tokens are revoked. This session gets new tokens.
  await revokeAllSessions(userId);
  const fresh = await User.findById(userId).lean();
  if (!fresh) throw new HttpError(401, 'session_invalid', 'Your session has ended. Please sign in again.');

  const tokens = await issueSession(
    {
      _id: fresh._id,
      role: fresh.role,
      companyId: fresh.companyId ?? null,
      tokenVersion: fresh.tokenVersion,
    },
    settings,
    newFamilyId(),
    context,
  );
  await writeAudit({
    companyId: user.companyId ? String(user.companyId) : null,
    ownerId: userId,
    actor: { type: 'user', id: userId, role: user.role as 'user' },
    action: 'auth.password_changed',
    ip: context.ip,
  });
  return tokens;
}
