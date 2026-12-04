import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigError, parseConfig } from '../src/config.js';

const validEnv = {
  NODE_ENV: 'test',
  PORT: '4000',
  MONGODB_URI: 'mongodb://localhost:27017/ecm_test?replicaSet=rs0',
  JWT_SECRET: 'x'.repeat(40),
  JWT_ISSUER: 'ecm-api',
  JWT_AUDIENCE: 'ecm-web',
  COOKIE_SECURE: 'false',
  USER_DATA_KEY: randomBytes(32).toString('base64'),
  EMAIL_HASH_PEPPER: 'p'.repeat(40),
  API_KEY_PEPPER: 'q'.repeat(40),
};

describe('parseConfig', () => {
  it('returns typed settings when everything is present', () => {
    const config = parseConfig(validEnv);
    expect(config.PORT).toBe(4000);
    expect(config.COOKIE_SECURE).toBe(false);
    expect(config.userDataKeys.currentVersion).toBe(1);
  });

  it('refuses to start when a required setting is missing and names it', () => {
    const { JWT_SECRET: _removed, ...withoutSecret } = validEnv;
    expect(() => parseConfig(withoutSecret)).toThrow(ConfigError);
    expect(() => parseConfig(withoutSecret)).toThrow(/JWT_SECRET/);
  });

  it('refuses a JWT secret that is too short, without printing the value', () => {
    const env = { ...validEnv, JWT_SECRET: 'tooshort-SECRETVALUE' };
    let message = '';
    try {
      parseConfig(env);
    } catch (err) {
      message = err instanceof Error ? err.message : '';
    }
    expect(message).toMatch(/JWT_SECRET/);
    expect(message).not.toContain('tooshort-SECRETVALUE');
  });

  it('refuses a user data key that is not 32 bytes', () => {
    expect(() => parseConfig({ ...validEnv, USER_DATA_KEY: 'c2hvcnQ=' })).toThrow(/USER_DATA_KEY/);
  });

  it('accepts only true or false for COOKIE_SECURE', () => {
    expect(() => parseConfig({ ...validEnv, COOKIE_SECURE: 'yes' })).toThrow(/COOKIE_SECURE/);
  });

  it('rejects a port outside the valid range', () => {
    expect(() => parseConfig({ ...validEnv, PORT: '70000' })).toThrow(/PORT/);
  });
});

describe('parseConfig CORS_ORIGIN', () => {
  it('is off by default, with ordinary SameSite=Strict cookies', () => {
    const config = parseConfig(validEnv);
    expect(config.corsOrigins).toEqual([]);
    expect(config.cookieSameSite).toBe('strict');
  });

  it('reads a comma-separated list and normalizes each origin', () => {
    const config = parseConfig({
      ...validEnv,
      CORS_ORIGIN: ' https://App.example.com/ , http://localhost:5173 ',
    });
    expect(config.corsOrigins).toEqual(['https://app.example.com', 'http://localhost:5173']);
  });

  it('uses SameSite=None only when cookies are Secure', () => {
    const secure = parseConfig({
      ...validEnv,
      CORS_ORIGIN: 'https://app.example.com',
      COOKIE_SECURE: 'true',
    });
    const notSecure = parseConfig({ ...validEnv, CORS_ORIGIN: 'https://app.example.com' });
    expect(secure.cookieSameSite).toBe('none');
    expect(notSecure.cookieSameSite).toBe('strict');
  });

  it('refuses an entry that is not a bare origin, without printing it', () => {
    let message = '';
    try {
      parseConfig({ ...validEnv, CORS_ORIGIN: 'https://app.example.com/dashboard' });
    } catch (err) {
      message = err instanceof Error ? err.message : '';
    }
    expect(message).toMatch(/CORS_ORIGIN/);
    expect(message).not.toContain('/dashboard');
  });
});
