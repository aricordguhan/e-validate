import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { HealthResponseSchema } from '../src/shared/index.js';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { testSettings } from './helpers/settings.js';

const app = createApp({ logger: createLogger('silent'), settings: testSettings() });

describe('GET /api/health', () => {
  it('returns 200 with a valid health body', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(HealthResponseSchema.parse(res.body).status).toBe('ok');
  });

  it('sends security headers and hides the framework name', async () => {
    const res = await request(app).get('/api/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('does not allow cross-origin requests', async () => {
    const res = await request(app).get('/api/health').set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('error handling', () => {
  it('answers unknown API routes with a JSON 404', async () => {
    const res = await request(app).get('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });

  it('rejects bodies over the 1 MB limit with 413', async () => {
    const big = JSON.stringify({ data: 'a'.repeat(2 * 1024 * 1024) });
    const res = await request(app).post('/api/anything').set('Content-Type', 'application/json').send(big);
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('payload_too_large');
  });
});
