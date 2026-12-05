import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import mongoSanitize from 'express-mongo-sanitize';
import type { AppLogger } from './utils/logger.js';
import { HttpError } from './utils/errors.js';
import { createErrorHandler } from './middleware/errorHandler.js';
import { healthRouter } from './routes/health.js';
import { createAuthRouter } from './routes/auth.js';
import type { AuthSettings } from './services/authService.js';
import { createCompaniesRouter } from './routes/companies.js';
import { createUsersRouter } from './routes/users.js';
import { createErpRouter } from './routes/erpSystems.js';
import { createDrcSettingsRouter } from './routes/drcSettings.js';
import { createBatchesRouter, createIngestRouter } from './routes/ingest.js';
import { createErpDocumentsRouter } from './routes/erpDocuments.js';
import { createDocumentsRouter } from './routes/documents.js';
import { createDrcPushLogRouter, createDrcPushReceiver } from './routes/drcPush.js';
import { createIncomingRouter } from './routes/incoming.js';
import { createAuditRouter } from './routes/audit.js';
import { createDashboardRouter } from './routes/dashboard.js';
import { createCountriesRouter } from './routes/countries.js';
import { defaultDrcRuntime, type DrcRuntime } from './drc/runtime.js';

// Ingest reads its own raw body (files). The ERP intake POST /api/v1/documents reads its own raw body too (JSON or XML).
function readsRawBody(path: string, method: string): boolean {
  return (
    path.startsWith('/api/v1/ingest') ||
    (path === '/api/v1/documents' && method === 'POST') ||
    (method === 'POST' && path.startsWith('/api/v1/drc/push/'))
  );
}

export interface AppDeps {
  logger: AppLogger;
  settings: AuthSettings;
  drc?: DrcRuntime;
  // Origins allowed to call the API with cookies (CORS_ORIGIN). Empty: no cross-origin access at all.
  corsOrigins?: string[];
}

export function createApp({
  logger,
  settings,
  drc = defaultDrcRuntime,
  corsOrigins = [],
}: AppDeps): express.Express {
  const app = express();

  app.use(helmet());
  // CORS is off unless CORS_ORIGIN lists the browser app's origin(s). Listed origins only, with credentials.
  // The browser then sends the CSRF token in X-CSRF-Token (allowed by default), which requireCsrf still checks.
  app.use(
    corsOrigins.length > 0 ? cors({ origin: corsOrigins, credentials: true }) : cors({ origin: false }),
  );
  // Strips keys beginning with "$" or containing "." from request data (NoSQL injection).
  app.use(mongoSanitize());
  // Body size limit. Uploads (CSV, XML, Excel) get their own limits in the ingest phase.
  // JSON is parsed here for ordinary routes. Ingest and the ERP API read the raw body themselves (files, XML).
  const jsonParser = express.json({ limit: '1mb' });
  app.use((req, res, next) => (readsRawBody(req.path, req.method) ? next() : jsonParser(req, res, next)));
  app.use(cookieParser());

  app.use('/api', healthRouter);
  app.use('/api/auth', createAuthRouter(settings, logger));
  app.use('/api/v1/companies', createCompaniesRouter(settings));
  app.use('/api/v1/users', createUsersRouter(settings));
  app.use('/api/v1/erp-systems', createErpRouter(settings));
  app.use('/api/v1/ingest', createIngestRouter(settings));
  app.use('/api/v1/batches', createBatchesRouter(settings));
  // Same prefix, two audiences: X-API-Key or the ERP POST go to the ERP intake; everything else is the cockpit.
  const erpDocuments = createErpDocumentsRouter(settings);
  const cockpitDocuments = createDocumentsRouter(settings);
  app.use('/api/v1/documents', (req, res, next) =>
    req.headers['x-api-key'] || (req.method === 'POST' && req.path === '/')
      ? erpDocuments(req, res, next)
      : cockpitDocuments(req, res, next),
  );
  app.use('/api/v1/settings/drc', createDrcSettingsRouter(settings, drc));
  const drcDeps = { runtime: drc, logger, keys: settings.userDataKeys };
  // The push receiver first: it has no login (the token is the credential). The log is behind a login.
  app.use('/api/v1/drc', createDrcPushReceiver(drcDeps));
  app.use('/api/v1/drc', createDrcPushLogRouter(settings, drcDeps));
  app.use('/api/v1/incoming', createIncomingRouter(settings));
  app.use('/api/v1/audit', createAuditRouter(settings));
  app.use('/api/v1/dashboard', createDashboardRouter(settings));
  app.use('/api/v1/countries', createCountriesRouter(settings));

  app.use('/api', (_req, _res, next) => {
    next(new HttpError(404, 'not_found', 'No such API route.'));
  });

  app.use(createErrorHandler(logger));
  return app;
}
