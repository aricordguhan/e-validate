import express, { Router, type Request, type Response } from 'express';
import { asyncRoute } from '../utils/asyncRoute.js';
import { verifyJwt } from '../middleware/verifyJwt.js';
import { requireRole } from '../middleware/requireRole.js';
import { requireCsrf } from '../security/csrf.js';
import { constantTimeEqual, sha256Hex } from '../security/hashing.js';
import type { AuthSettings } from '../services/authService.js';
import { receivePush, reprocessPush, replyXml, type PushContext } from '../services/drcPushService.js';
import * as pushLog from '../services/drcPushQueries.js';
import { companyParam } from '../services/permissions.js';
import { HttpError } from '../utils/errors.js';
import type { DrcRuntime } from '../drc/runtime.js';
import type { AppLogger } from '../utils/logger.js';

export interface DrcRouteDeps {
  runtime: DrcRuntime;
  logger: AppLogger;
  keys: PushContext['keys'];
}

// Only the token and the systemid decide whether a push is accepted. Neither is logged.
export function checkPushAuth(
  token: string,
  systemId: string,
  runtime: DrcRuntime,
  authorization = '',
): string | null {
  if (!runtime.pushToken || runtime.pushSystemIds.length === 0) return 'push is not configured';
  if (!constantTimeEqual(token, runtime.pushToken)) return 'wrong token';
  if (!runtime.pushSystemIds.includes(systemId))
    return systemId ? 'systemid not allowed' : 'no systemid header';
  if (runtime.pushUser && runtime.pushPassword && !basicMatches(authorization, runtime)) {
    return 'basic auth missing or wrong';
  }
  return null;
}

// The Authorization header must be Basic with the configured user and password. The scheme is not case-sensitive.
// Both sides are reduced to SHA-256 first, so the comparison is constant-time and length-independent.
function basicMatches(authorization: string, runtime: DrcRuntime): boolean {
  const match = /^basic\s+(\S+)$/i.exec(authorization);
  const expected = Buffer.from(`${runtime.pushUser}:${runtime.pushPassword}`, 'utf8').toString('base64');
  return constantTimeEqual(sha256Hex(match?.[1] ?? ''), sha256Hex(expected));
}

// POST /api/v1/drc/push/:token: what SAP DRC sends. Not behind a login (the token is the credential), not CSRF-checked.
export function createDrcPushReceiver(deps: DrcRouteDeps): Router {
  const router = Router();
  const raw = express.raw({ type: () => true, limit: '5mb' });

  router.post(
    '/push/:token',
    raw,
    asyncRoute(async (req: Request, res: Response) => {
      const systemId = req.get('systemid') ?? '';
      const reason = checkPushAuth(
        String(req.params.token ?? ''),
        systemId,
        deps.runtime,
        req.get('authorization') ?? '',
      );
      if (reason) {
        // Logged without the token: the reason and the system ID only.
        deps.logger.warn({ reason, systemId: systemId.slice(0, 60) }, 'drc push refused');
        res.status(401).end();
        return;
      }
      const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
      const result = await receivePush(body, {
        runtime: deps.runtime,
        keys: deps.keys,
        logger: deps.logger,
        systemId,
      });
      deps.logger.info(
        {
          pushId: result.pushId,
          duplicate: result.duplicate,
          status: result.reply.status,
          systemId: systemId.slice(0, 60),
        },
        'drc push received',
      );
      res.status(200);
      res.setHeader('Content-Type', 'text/xml; charset=UTF-8');
      res.end(replyXml(result.reply));
    }),
  );

  return router;
}

// /api/v1/drc/pushes: the push log. Superadmins see every push (including unmatched ones); admins see their company.
export function createDrcPushLogRouter(settings: AuthSettings, deps: DrcRouteDeps): Router {
  const router = Router();
  router.use('/pushes', verifyJwt(settings), requireCsrf, requireRole('superadmin', 'admin'));

  router.get(
    '/pushes',
    asyncRoute(async (req, res) => {
      res.json(
        await pushLog.listPushes(req.user!, companyParam(req.user!, req.query as Record<string, unknown>), {
          kind: typeof req.query.kind === 'string' ? req.query.kind : undefined,
          processing: typeof req.query.status === 'string' ? req.query.status : undefined,
        }),
      );
    }),
  );

  router.get(
    '/pushes/:id',
    asyncRoute(async (req, res) => {
      res.json(
        await pushLog.getPush(
          req.user!,
          String(req.params.id),
          companyParam(req.user!, req.query as Record<string, unknown>),
          deps.keys,
        ),
      );
    }),
  );

  router.post(
    '/pushes/:id/reprocess',
    requireRole('superadmin'),
    asyncRoute(async (req, res) => {
      const id = String(req.params.id);
      await pushLog.assertVisible(req.user!, id);
      try {
        res.json(
          await reprocessPush(id, {
            runtime: deps.runtime,
            keys: deps.keys,
            logger: deps.logger,
            systemId: '',
          }),
        );
      } catch {
        throw new HttpError(
          422,
          'reprocess_failed',
          'The push could not be processed again. See the server log.',
        );
      }
    }),
  );

  return router;
}
