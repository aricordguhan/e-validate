import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // A test that takes longer than this fails instead of hanging the run.
    testTimeout: 20_000,
    hookTimeout: 30_000,
    // Closing the in-memory MongoDB and the servers in afterAll must finish within this time.
    teardownTimeout: 10_000,
    // API tests share one in-memory MongoDB replica set (needed for transactions).
    fileParallelism: false,
    coverage: {
      provider: 'v8',
      include: [
        'src/services/**',
        'src/security/**',
        'src/validation/**',
        'src/ingest/**',
        'src/drc/**',
        'src/workers/**',
      ],
      exclude: ['src/scripts/**', 'src/drc/mockDrc.ts'],
      reporter: ['text', 'json-summary'],
      // Decision (PLAN phase 9): at least 85% on services and security.
      thresholds: { lines: 85, functions: 85, statements: 85, branches: 70 },
    },
  },
});
