// Access tokens (JWT, HS256, 15 minutes) and opaque refresh tokens (7 days, stored only as SHA-256).
import { randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { RoleSchema } from '../shared/index.js';

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface JwtSettings {
  jwtSecret: string;
  jwtIssuer: string;
  jwtAudience: string;
}

export interface AccessClaims {
  sub: string; // user id
  role: z.infer<typeof RoleSchema>;
  cid: string | null; // company id, null for superadmin
  tv: number; // tokenVersion at sign-in; logout-all and password change bump it
  fam: string; // session family, so logout can revoke this session's refresh tokens
}

const ClaimsSchema = z.object({
  sub: z.string().min(1),
  role: RoleSchema,
  cid: z.string().nullable(),
  tv: z.number().int().min(0),
  fam: z.string().min(1),
});

export function signAccessToken(claims: AccessClaims, settings: JwtSettings): string {
  return jwt.sign(claims, settings.jwtSecret, {
    algorithm: 'HS256',
    issuer: settings.jwtIssuer,
    audience: settings.jwtAudience,
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
  });
}

// Only HS256 is accepted. Signature, issuer, audience and expiry are all checked.
// ignoreExpiration is used by logout only, so an expired session can still be closed.
export function verifyAccessToken(
  token: string,
  settings: JwtSettings,
  options: { ignoreExpiration?: boolean } = {},
): AccessClaims {
  const decoded = jwt.verify(token, settings.jwtSecret, {
    algorithms: ['HS256'],
    issuer: settings.jwtIssuer,
    audience: settings.jwtAudience,
    ignoreExpiration: options.ignoreExpiration ?? false,
  });
  const parsed = ClaimsSchema.safeParse(decoded);
  if (!parsed.success) throw new Error('Unexpected token claims.');
  return parsed.data;
}

// Opaque refresh token: 256 random bits. The client gets it; the database gets only its SHA-256.
export function newRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

export function newFamilyId(): string {
  return randomBytes(16).toString('hex');
}
