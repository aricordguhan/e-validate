import type { ErrorRequestHandler } from 'express';
import type { AppLogger } from '../utils/logger.js';
import { HttpError } from '../utils/errors.js';

// Central error handler: always answers with { error: { code, message } }.
// Stack traces, request bodies and stored values are never sent to the client or logged.
export function createErrorHandler(logger: AppLogger): ErrorRequestHandler {
  return (err: unknown, req, res, _next) => {
    if (err instanceof HttpError) {
      const body: { code: string; message: string; details?: unknown } = {
        code: err.code,
        message: err.message,
      };
      if (err.details !== undefined) body.details = err.details;
      res.status(err.status).json({ error: body });
      return;
    }

    // Unique index hit (duplicate name, TRN, e-mail, key...). The message never says which value or who owns it.
    if (isDuplicateKeyError(err)) {
      res.status(409).json({
        error: { code: 'duplicate', message: 'This value is already in use. Choose another one.' },
      });
      return;
    }

    // Errors from body-parser and other middleware carry a client status (e.g. 413).
    const status = getClientStatus(err);
    if (status !== null) {
      res.status(status).json({ error: { code: codeForStatus(status), message: clientMessage(status) } });
      return;
    }

    logger.error({ path: safePath(req.path), err: { name: errorName(err) } }, 'unhandled error');
    res
      .status(500)
      .json({ error: { code: 'internal_error', message: 'Something went wrong. Please try again.' } });
  };
}

function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000;
}

function getClientStatus(err: unknown): number | null {
  if (typeof err === 'object' && err !== null && 'status' in err) {
    const status = (err as { status: unknown }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) return status;
  }
  return null;
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown';
}

function codeForStatus(status: number): string {
  if (status === 413) return 'payload_too_large';
  if (status === 400) return 'bad_request';
  return 'client_error';
}

function clientMessage(status: number): string {
  if (status === 413) return 'The request is too large.';
  if (status === 400) return 'The request could not be read.';
  return 'The request was not accepted.';
}

// The push endpoint carries its token in the path. That segment is never written to the log.
export function safePath(path: string): string {
  return path.replace(/^(\/api\/v1\/drc\/push\/)[^/]+/, '$1[REDACTED]');
}
