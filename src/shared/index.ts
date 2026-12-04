// Shared types and Zod schemas used by both backend and frontend.
import { z } from 'zod';
import { ROLES } from './enums.js';

export * from './enums.js';
export * from './schemas/auth.js';

export const RoleSchema = z.enum(ROLES);
export type Role = z.infer<typeof RoleSchema>;

export const SERVICE_NAME = 'ecm-backend';

export const HealthResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.string(),
  time: z.iso.datetime(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;
export * from './schemas/admin.js';
export * from './schemas/ingest.js';
