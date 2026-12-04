import type { AuthSettings } from '../../src/services/authService.js';
import { testKeyRing } from './testDb.js';

// Settings for the test app. COOKIE_SECURE is off because supertest talks plain HTTP.
export function testSettings(overrides: Partial<AuthSettings> = {}): AuthSettings {
  return {
    jwtSecret: 'test-jwt-secret-that-is-long-enough-for-hs256',
    jwtIssuer: 'ecm-api',
    jwtAudience: 'ecm-web',
    cookieSecure: false,
    emailHashPepper: 'test-email-pepper-that-is-at-least-32-chars',
    apiKeyPepper: 'test-api-key-pepper-that-is-at-least-32-chars',
    userDataKeys: testKeyRing(),
    ...overrides,
  };
}
