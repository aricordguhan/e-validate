import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { createLogger } from './utils/logger.js';
import { connectDb, disconnectDb } from './db.js';
import type { AuthSettings } from './services/authService.js';
import type { DrcRuntime } from './drc/runtime.js';
import { startSubmitWorker } from './workers/submitWorker.js';

const config = loadConfig();
const logger = createLogger(config.NODE_ENV === 'production' ? 'info' : 'debug');
const settings: AuthSettings = {
  jwtSecret: config.JWT_SECRET,
  jwtIssuer: config.JWT_ISSUER,
  jwtAudience: config.JWT_AUDIENCE,
  cookieSecure: config.COOKIE_SECURE,
  cookieSameSite: config.cookieSameSite,
  emailHashPepper: config.EMAIL_HASH_PEPPER,
  apiKeyPepper: config.API_KEY_PEPPER,
  userDataKeys: config.userDataKeys,
};
const drc: DrcRuntime = {
  pushToken: config.DRC_PUSH_TOKEN,
  pushUser: config.DRC_PUSH_USER,
  pushPassword: config.DRC_PUSH_PASSWORD,
  pushSystemIds: config.DRC_PUSH_SYSTEM_ID.split(',')
    .map((item) => item.trim())
    .filter(Boolean),
  uuidMode: config.DRC_UUID_MODE,
  submitPath: config.DRC_SUBMIT_PATH,
  fallback: {
    baseUrl: config.DRC_BASE_URL || undefined,
    tokenUrl: config.DRC_TOKEN_URL || undefined,
    clientId: config.DRC_CLIENT_ID || undefined,
    clientSecret: config.DRC_CLIENT_SECRET || undefined,
  },
};
const app = createApp({ logger, settings, drc, corsOrigins: config.corsOrigins });

await connectDb(config.MONGODB_URI);
logger.info('database connected');

const stopWorker = startSubmitWorker({ runtime: drc, keys: config.userDataKeys, logger }, 3000);

// Production (for example Render) listens on all interfaces, because the platform's router must reach it.
// Otherwise it listens on this PC only, and a reverse proxy in front of it is the only way in from outside.
const host = config.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1';
const server = app.listen(config.PORT, host, () => {
  logger.info({ port: config.PORT, host, env: config.NODE_ENV }, `API listening on ${host}`);
});

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  logger.info({ signal }, 'shutting down');
  await stopWorker();
  server.close(() => {
    void disconnectDb().finally(() => process.exit(0));
  });
}

process.on('SIGINT', (signal) => void shutdown(signal));
process.on('SIGTERM', (signal) => void shutdown(signal));
