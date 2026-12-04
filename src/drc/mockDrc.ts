// A local stand-in for SAP DRC (token endpoint and send call). Used by the tests and by `npm run drc:mock`.
// It records what it receives and can be told to answer with a fault, an error or silence.
import express from 'express';
import type { Server } from 'node:http';
import { DEFAULT_SUBMIT_PATH } from './runtime.js';

export type MockMode = 'ok' | 'reject' | 'server_error' | 'client_error' | 'unavailable' | 'hang';

export interface MockDrcOptions {
  clientId: string;
  clientSecret: string;
  submitPath?: string;
}

export interface MockDrc {
  app: express.Express;
  submissions: { body: string; authorization: string | undefined }[];
  tokenRequests: number;
  mode: MockMode;
  setMode(mode: MockMode): void;
  reset(): void;
}

const REJECT_FAULT = `<?xml version="1.0" encoding="UTF-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><soap:Fault>
<faultcode>soap:Server</faultcode><faultstring>Validation failed</faultstring>
<detail><message>[ibr-143-ae] Mock rule: the document failed the Peppol Schematron check.</message></detail>
</soap:Fault></soap:Body></soap:Envelope>`;

const RECEIVED = `<?xml version="1.0" encoding="UTF-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><Received/></soap:Body></soap:Envelope>`;

export function createMockDrc(options: MockDrcOptions): MockDrc {
  const submitPath = options.submitPath ?? DEFAULT_SUBMIT_PATH;
  const state: MockDrc = {
    app: express(),
    submissions: [],
    tokenRequests: 0,
    mode: 'ok',
    setMode(mode) {
      state.mode = mode;
    },
    reset() {
      state.submissions = [];
      state.tokenRequests = 0;
      state.mode = 'ok';
    },
  };
  const app = state.app;
  const expected = `Basic ${Buffer.from(`${options.clientId}:${options.clientSecret}`).toString('base64')}`;
  let tokenCount = 0;
  const tokens = new Set<string>();

  app.post('/oauth/token', express.urlencoded({ extended: false }), (req, res) => {
    state.tokenRequests += 1;
    if (req.get('authorization') !== expected || req.body?.grant_type !== 'client_credentials') {
      res.status(401).json({ error: 'invalid_client', error_description: 'Bad client credentials' });
      return;
    }
    tokenCount += 1;
    const value = `mock-token-${tokenCount}`;
    tokens.add(value);
    res.json({ access_token: value, token_type: 'bearer', expires_in: 3600 });
  });

  app.post(submitPath, express.text({ type: () => true, limit: '5mb' }), async (req, res) => {
    const auth = req.get('authorization') ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!tokens.has(token)) {
      res.status(401).type('text/plain').send('unauthorized');
      return;
    }
    const body = typeof req.body === 'string' ? req.body : '';
    state.submissions.push({ body, authorization: auth });
    switch (state.mode) {
      case 'ok':
        res.status(200).type('text/xml').send(RECEIVED);
        return;
      case 'reject':
        res.status(500).type('text/xml').send(REJECT_FAULT);
        return;
      case 'server_error':
        res.status(503).type('text/plain').send('temporarily unavailable');
        return;
      case 'client_error':
        res.status(400).type('text/plain').send('bad request');
        return;
      case 'unavailable':
        res.status(429).type('text/plain').send('slow down');
        return;
      case 'hang':
        // Never answers: the caller's timeout gives up.
        return;
    }
  });

  return state;
}

// Starts the mock on a port (0 = any free port) and returns the server and its base URL.
export function listenMock(mock: MockDrc, port = 0): Promise<{ server: Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = mock.app.listen(port, '127.0.0.1', () => {
      const address = server.address();
      const actual = typeof address === 'object' && address ? address.port : port;
      resolve({ server, baseUrl: `http://127.0.0.1:${actual}` });
    });
  });
}
