import { Router } from 'express';
import express from 'express';
import { asyncRoute } from '../utils/asyncRoute.js';
import { apiKeyAuth } from '../middleware/apiKeyAuth.js';
import { HttpError } from '../utils/errors.js';
import type { AuthSettings } from '../services/authService.js';
import * as erp from '../services/erpDocumentService.js';

// ERP body limit: 100 invoices with lines fit well inside 2 MB.
export const ERP_BODY_LIMIT = '2mb';

// /api/v1/documents: the ERP API. Authenticated by X-API-Key only (no cookies, so CSRF does not apply).
export function createErpDocumentsRouter(settings: AuthSettings): Router {
  const router = Router();
  router.use(apiKeyAuth(settings.apiKeyPepper));
  const raw = express.raw({ type: () => true, limit: ERP_BODY_LIMIT });

  router.post(
    '/',
    raw,
    asyncRoute(async (req, res) => {
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0)
        throw new HttpError(400, 'validation_failed', 'The body is empty.');
      const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
      if (!contentType.includes('json') && !contentType.includes('xml')) {
        throw new HttpError(415, 'unsupported_media_type', 'Send application/json or application/xml.');
      }
      const parsed = erp.parseErpBody(contentType, body.toString('utf8'));
      if (parsed.errors.length > 0) {
        throw new HttpError(400, 'validation_failed', 'The body could not be read.', {
          errors: parsed.errors,
        });
      }
      res.status(200).json(await erp.intake(req.erp!, parsed.items));
    }),
  );

  router.get(
    '/by-uuid/:uuid/status',
    asyncRoute(async (req, res) => {
      res.json(await erp.statusByUuid(req.erp!, String(req.params.uuid)));
    }),
  );

  return router;
}
