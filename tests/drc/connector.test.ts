// The SAP DRC client against the local mock over real HTTP: token, send, faults, retry classes and timeouts.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createMockDrc, listenMock, type MockDrc } from '../../src/drc/mockDrc.js';
import { createDrcConnector, DrcError, DrcRejection } from '../../src/drc/connector.js';
import { DEFAULT_SUBMIT_PATH } from '../../src/drc/runtime.js';
import type { Server } from 'node:http';

const CLIENT_ID = 'mock-client';
const CLIENT_SECRET = 'mock-secret-value';
let mock: MockDrc;
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  mock = createMockDrc({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  ({ server, baseUrl } = await listenMock(mock));
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => mock.reset());

const endpoint = (overrides: Partial<{ clientSecret: string; submitPath: string }> = {}) => ({
  baseUrl,
  tokenUrl: `${baseUrl}/oauth/token`,
  clientId: CLIENT_ID,
  clientSecret: overrides.clientSecret ?? CLIENT_SECRET,
  submitPath: overrides.submitPath ?? DEFAULT_SUBMIT_PATH,
});

const call = {
  ublXml:
    '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"><cbc:UUID xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">UUID-1</cbc:UUID></Invoice>',
  root: 'Invoice' as const,
  customizationId: 'urn:peppol:pint:billing-1@ae-1',
  sender: '0235:1000000001',
  receiver: '0235:1000000011',
  instanceId: 'A1B2C3D4E5F60718293A4B5C6D7E8F90',
  createdAt: '2026-12-03T07:34:37Z',
};

describe('login', () => {
  it('a valid service key logs in', async () => {
    const result = await createDrcConnector({ endpoint: endpoint() }).checkLogin();
    expect(result.expiresInSeconds).toBeGreaterThan(0);
    expect(mock.tokenRequests).toBe(1);
  });

  it('a wrong secret is refused and not retried', async () => {
    const connector = createDrcConnector({ endpoint: endpoint({ clientSecret: 'wrong' }) });
    const err = await connector.checkLogin().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DrcError);
    expect((err as DrcError).retryable).toBe(false);
  });

  it('names the missing setting and sends nothing when settings are missing', async () => {
    const connector = createDrcConnector({ endpoint: { ...endpoint(), baseUrl: undefined } });
    await expect(connector.send(call)).rejects.toThrow(/DRC_BASE_URL/);
    expect(mock.submissions).toHaveLength(0);
  });
});

describe('send', () => {
  it('sends a SOAP SBDH envelope with a bearer token and the cbc:UUID', async () => {
    await createDrcConnector({ endpoint: endpoint() }).send(call);
    expect(mock.submissions).toHaveLength(1);
    const sent = mock.submissions[0]!;
    expect(sent.authorization).toMatch(/^Bearer mock-token-/);
    expect(sent.body).toContain('<sh:StandardBusinessDocument');
    expect(sent.body).toContain(
      '<sh:InstanceIdentifier>A1B2C3D4E5F60718293A4B5C6D7E8F90</sh:InstanceIdentifier>',
    );
    expect(sent.body).toContain(
      '<cbc:UUID xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">UUID-1</cbc:UUID>',
    );
  });

  it('a fault from DRC is a rejection with every rule, not retried', async () => {
    mock.setMode('reject');
    const err = await createDrcConnector({ endpoint: endpoint() })
      .send(call)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DrcRejection);
    expect((err as DrcRejection).retryable).toBe(false);
    expect((err as DrcRejection).messages[0]?.code).toBe('ibr-143-ae');
  });

  it('HTTP 503 is retryable', async () => {
    mock.setMode('server_error');
    const err = (await createDrcConnector({ endpoint: endpoint() })
      .send(call)
      .catch((e: unknown) => e)) as DrcError;
    expect(err.retryable).toBe(true);
    expect(err.status).toBe(503);
  });

  it('HTTP 429 is retryable', async () => {
    mock.setMode('unavailable');
    const err = (await createDrcConnector({ endpoint: endpoint() })
      .send(call)
      .catch((e: unknown) => e)) as DrcError;
    expect(err.retryable).toBe(true);
  });

  it('HTTP 400 is not retryable', async () => {
    mock.setMode('client_error');
    const err = (await createDrcConnector({ endpoint: endpoint() })
      .send(call)
      .catch((e: unknown) => e)) as DrcError;
    expect(err.retryable).toBe(false);
    expect(err.status).toBe(400);
  });

  it('a call that never answers times out and is retryable', async () => {
    mock.setMode('hang');
    const err = (await createDrcConnector({ endpoint: endpoint(), timeoutMs: 150 })
      .send(call)
      .catch((e: unknown) => e)) as DrcError;
    expect(err.retryable).toBe(true);
    expect(err.message).toMatch(/timed out/);
  }, 10_000);
});
