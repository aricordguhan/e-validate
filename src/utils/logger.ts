import pino from 'pino';

export type AppLogger = pino.Logger;

// Anything that could carry a secret is redacted before it is written (PLAN section 6.4).
const REDACT_PATHS = [
  'req.headers.cookie',
  'req.headers.authorization',
  'req.headers["x-api-key"]',
  'req.headers["x-csrf-token"]',
  'req.headers["set-cookie"]',
  'res.headers["set-cookie"]',
  '*.password',
  '*.newPassword',
  '*.currentPassword',
  '*.tempPassword',
  '*.passwordHash',
  '*.token',
  '*.refreshToken',
  '*.accessToken',
  '*.apiKey',
  '*.secret',
  '*.clientSecret',
  '*.cookie',
  '*.authorization',
  '*.payloadBase64',
  // Nested values (one level down): pino's wildcard matches a single level only.
  ...[
    'password',
    'newPassword',
    'currentPassword',
    'tempPassword',
    'passwordHash',
    'token',
    'refreshToken',
    'accessToken',
    'apiKey',
    'secret',
    'clientSecret',
  ].map((name) => `*.*.${name}`),
];

// The destination is the process output unless a test passes its own stream.
export function createLogger(level: string = 'info', destination?: pino.DestinationStream): AppLogger {
  const options = { level, redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } };
  return destination ? pino(options, destination) : pino(options);
}
