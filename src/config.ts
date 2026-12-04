// The only file that reads process.env. Validates every setting once at start-up.
// Error messages name the setting but never print its value.
import { z } from 'zod';
import { parseKeyRing, type KeyRing } from './security/crypto.js';

const BooleanFlag = z.enum(['true', 'false']).transform((value) => value === 'true');

const Base64Key32 = z
  .string()
  .min(1, 'is required')
  .refine((value) => {
    const bytes = Buffer.from(value, 'base64');
    return bytes.length === 32 && bytes.toString('base64') === value;
  }, 'must be 32 bytes encoded as base64');

const ConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']),
  PORT: z.coerce.number().int().min(1).max(65535),
  MONGODB_URI: z.string().min(1),
  JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
  JWT_ISSUER: z.string().min(1),
  JWT_AUDIENCE: z.string().min(1),
  COOKIE_SECURE: BooleanFlag,
  USER_DATA_KEY: Base64Key32,
  USER_DATA_KEY_VERSION: z.coerce.number().int().min(1).default(1),
  USER_DATA_KEYS_OLD: z.string().optional().default(''),
  EMAIL_HASH_PEPPER: z.string().min(32, 'must be at least 32 characters'),
  API_KEY_PEPPER: z.string().min(32, 'must be at least 32 characters'),
  // Only needed when the database has no users yet (seed and first start).
  SUPERADMIN_INITIAL_EMAIL: z.string().optional().default(''),
  SUPERADMIN_INITIAL_PASSWORD: z.string().optional().default(''),
  // SAP DRC fallback values, used when a company has no settings of its own (local and demo use).
  DRC_BASE_URL: z.string().optional().default(''),
  DRC_TOKEN_URL: z.string().optional().default(''),
  DRC_CLIENT_ID: z.string().optional().default(''),
  DRC_CLIENT_SECRET: z.string().optional().default(''),
  DRC_SUBMIT_PATH: z.string().min(1).default('/cxf/PeppolSendDocumentTest'),
  DRC_PUSH_TOKEN: z
    .string()
    .optional()
    .default('')
    .refine((value) => value === '' || value.length >= 32, 'must be at least 32 characters when set'),
  DRC_PUSH_SYSTEM_ID: z.string().optional().default(''),
  DRC_UUID_MODE: z.enum(['hash', 'instance']).default('hash'),
});

export interface Config extends Omit<z.infer<typeof ConfigSchema>, 'USER_DATA_KEYS_OLD'> {
  userDataKeys: KeyRing;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export function parseConfig(source: Record<string, string | undefined>): Config {
  const result = ConfigSchema.safeParse(source);
  if (!result.success) {
    const lines = result.error.issues.map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`);
    throw new ConfigError(`Missing or invalid settings (values are not shown):\n${lines.join('\n')}`);
  }

  const { USER_DATA_KEYS_OLD, ...rest } = result.data;
  let userDataKeys: KeyRing;
  try {
    userDataKeys = parseKeyRing({
      currentVersion: rest.USER_DATA_KEY_VERSION,
      currentKeyBase64: rest.USER_DATA_KEY,
      oldKeys: USER_DATA_KEYS_OLD,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'invalid';
    throw new ConfigError(
      `Missing or invalid settings (values are not shown):\n  - USER_DATA_KEYS_OLD: ${reason}`,
    );
  }
  return { ...rest, userDataKeys };
}

export function loadConfig(): Config {
  try {
    return parseConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\nFix backend/.env (see backend/.env.example) and start again.\n`);
      process.exit(1);
    }
    throw err;
  }
}
