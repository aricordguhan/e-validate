// Request bodies for the auth API. Unknown fields are rejected (strict).
import { z } from 'zod';

export const MIN_PASSWORD_CHARS = 12;

export const LoginSchema = z.strictObject({
  email: z.email().max(254),
  // Only checked for presence here; the strength rule applies when a password is set.
  password: z.string().min(1).max(256),
});
export type LoginBody = z.infer<typeof LoginSchema>;

export const ChangePasswordSchema = z.strictObject({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(MIN_PASSWORD_CHARS).max(256),
});
export type ChangePasswordBody = z.infer<typeof ChangePasswordSchema>;
