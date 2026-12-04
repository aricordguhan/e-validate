// CORS_ORIGIN, cross-site cookie attributes, and CSRF with a page on another origin. No database needed.
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { cookieSettings } from '../src/security/cookies.js';
import { createLogger } from '../src/utils/logger.js';
import { testSettings } from './helpers/settings.js';

const APP_ORIGIN = 'https://app.example.com';
const logger = createLogger('silent');

function setCookieFor(res: request.Response, name: string): string {
  const raw = res.headers['set-cookie'];
  const lines = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return lines.find((line) => line.startsWith(`${name}=`)) ?? '';
}

describe('CORS with CORS_ORIGIN', () => {
  const listed = createApp({ logger, settings: testSettings(), corsOrigins: [APP_ORIGIN] });
  const off = createApp({ logger, settings: testSettings() });

  it('answers the listed origin, with credentials', async () => {
    const res = await request(listed).get('/api/health').set('Origin', APP_ORIGIN);
    expect(res.headers['access-control-allow-origin']).toBe(APP_ORIGIN);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('does not answer any other origin', async () => {
    const res = await request(listed).get('/api/health').set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('allows the X-CSRF-Token header in the preflight from the listed origin', async () => {
    const res = await request(listed)
      .options('/api/v1/companies')
      .set('Origin', APP_ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'x-csrf-token,content-type');
    expect(res.headers['access-control-allow-origin']).toBe(APP_ORIGIN);
    expect(res.headers['access-control-allow-headers']?.toLowerCase()).toContain('x-csrf-token');
  });

  it('stays off when no origin is configured', async () => {
    const res = await request(off).get('/api/health').set('Origin', APP_ORIGIN);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('still refuses a state-changing request from the listed origin without the CSRF token', async () => {
    const res = await request(listed)
      .post('/api/auth/logout')
      .set('Origin', APP_ORIGIN)
      .set('Content-Type', 'application/json')
      .send({});
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('csrf_failed');
  });
});

describe('cookie attributes', () => {
  it('uses SameSite=Strict on the same origin (the default)', async () => {
    const app = createApp({ logger, settings: testSettings() });
    const res = await request(app).get('/api/auth/csrf');
    const cookie = setCookieFor(res, 'csrf');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).not.toContain('Secure');
    expect(res.body.csrfToken).toEqual(expect.any(String));
  });

  it('uses SameSite=None; Secure for a cross-origin app with secure cookies', async () => {
    const app = createApp({
      logger,
      settings: testSettings({ cookieSecure: true, cookieSameSite: 'none' }),
      corsOrigins: [APP_ORIGIN],
    });
    const res = await request(app).get('/api/auth/csrf').set('Origin', APP_ORIGIN);
    const cookie = setCookieFor(res, 'csrf');
    expect(cookie).toContain('SameSite=None');
    expect(cookie).toContain('Secure');
  });

  it('never sends SameSite=None without Secure', () => {
    expect(cookieSettings({ cookieSecure: false, cookieSameSite: 'none' })).toEqual({
      secure: false,
      sameSite: 'strict',
    });
    expect(cookieSettings({ cookieSecure: true, cookieSameSite: 'none' })).toEqual({
      secure: true,
      sameSite: 'none',
    });
    expect(cookieSettings({ cookieSecure: true })).toEqual({ secure: true, sameSite: 'strict' });
  });
});
