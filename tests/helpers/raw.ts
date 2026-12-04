// Raw-body requests (file uploads and ERP XML/JSON), with the same cookie and CSRF handling as the browser app.
import request from 'supertest';
import type { Express } from 'express';
import type { Actor } from './api.js';

export function rawPost(
  app: Express,
  actor: Actor | null,
  path: string,
  body: string | Buffer,
  contentType = 'application/octet-stream',
  headers: Record<string, string> = {},
) {
  let req = request(app).post(path).set('Content-Type', contentType);
  if (actor) req = req.set('Cookie', actor.cookie).set('x-csrf-token', actor.csrf);
  for (const [name, value] of Object.entries(headers)) req = req.set(name, value);
  return req.send(body);
}
