// Signs in as a user and makes authenticated, CSRF-protected requests (the way the browser does).
import request from 'supertest';
import type { Express } from 'express';
import { TEST_PASSWORD } from './people.js';

export interface Actor {
  cookie: string;
  csrf: string;
}

function cookieValue(res: request.Response, name: string): string {
  const raw = res.headers['set-cookie'];
  const lines = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const line of lines) {
    if (line.startsWith(`${name}=`)) return line.slice(name.length + 1).split(';')[0] ?? '';
  }
  return '';
}

export async function signIn(app: Express, email: string, password = TEST_PASSWORD): Promise<Actor> {
  const csrfRes = await request(app).get('/api/auth/csrf');
  const csrfCookie = cookieValue(csrfRes, 'csrf');
  const csrf = csrfRes.body.csrfToken as string;
  const res = await request(app)
    .post('/api/auth/login')
    .set('Cookie', `csrf=${csrfCookie}`)
    .set('x-csrf-token', csrf)
    .send({ email, password });
  if (res.status !== 200) throw new Error(`sign-in failed for a test user (HTTP ${res.status})`);
  return { cookie: `access_token=${cookieValue(res, 'access_token')}; csrf=${csrfCookie}`, csrf };
}

// Requests as an actor. Writes carry the CSRF header, as the browser app does.
export function as(app: Express, actor: Actor) {
  return {
    get: (path: string) => request(app).get(path).set('Cookie', actor.cookie),
    post: (path: string, body: object = {}) =>
      request(app).post(path).set('Cookie', actor.cookie).set('x-csrf-token', actor.csrf).send(body),
    patch: (path: string, body: object = {}) =>
      request(app).patch(path).set('Cookie', actor.cookie).set('x-csrf-token', actor.csrf).send(body),
    put: (path: string, body: object = {}) =>
      request(app).put(path).set('Cookie', actor.cookie).set('x-csrf-token', actor.csrf).send(body),
    delete: (path: string) =>
      request(app).delete(path).set('Cookie', actor.cookie).set('x-csrf-token', actor.csrf),
  };
}

export const strongPassword = 'a brand new long password';
