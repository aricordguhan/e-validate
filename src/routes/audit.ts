import { Router } from 'express';
import { asyncRoute } from '../utils/asyncRoute.js';
import { verifyJwt } from '../middleware/verifyJwt.js';
import { requireRole } from '../middleware/requireRole.js';
import type { AuthSettings } from '../services/authService.js';
import { listAudit } from '../services/auditQueryService.js';
import { companyParam } from '../services/permissions.js';

// /api/v1/audit: read only. Scope is decided by the service (user: own documents only).
export function createAuditRouter(settings: AuthSettings): Router {
  const router = Router();
  router.use(verifyJwt(settings), requireRole('superadmin', 'admin', 'controller', 'user'));

  router.get(
    '/',
    asyncRoute(async (req, res) => {
      res.json(
        await listAudit(
          req.user!,
          companyParam(req.user!, req.query as Record<string, unknown>),
          req.query as Record<string, unknown>,
        ),
      );
    }),
  );

  return router;
}
