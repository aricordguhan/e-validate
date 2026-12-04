// SAP DRC client: OAuth client credentials (token cached until shortly before expiry) and the send call.
// Retryable: network errors, timeouts, HTTP 429 and 5xx. Not retryable: other 4xx and a SOAP fault (DRC refused the document).
import { soapEnvelope, soapFault, wrapSbdh, type RuleMessage, type SbdhMeta } from './soap.js';
import type { DrcEndpoint } from './runtime.js';

export class DrcError extends Error {
  readonly retryable: boolean;
  readonly status: number | null;
  constructor(
    message: string,
    { retryable = false, status = null }: { retryable?: boolean; status?: number | null } = {},
  ) {
    super(message);
    this.name = 'DrcError';
    this.retryable = retryable;
    this.status = status;
  }
}

// DRC refused the document (a SOAP fault, e.g. a Schematron check). The same document gets the same answer, so no retry.
export class DrcRejection extends DrcError {
  readonly messages: RuleMessage[];
  constructor(message: string, messages: RuleMessage[]) {
    super(message, { retryable: false });
    this.name = 'DrcRejection';
    this.messages = messages;
  }
}

export interface EndpointSettings extends DrcEndpoint {
  submitPath: string;
}

// The settings that are still missing (names only, never values).
export function missingSettings(endpoint: DrcEndpoint & { submitPath?: string }): string[] {
  const checks: [string | undefined, string][] = [
    [endpoint.baseUrl, 'DRC_BASE_URL'],
    [endpoint.tokenUrl, 'DRC_TOKEN_URL'],
    [endpoint.clientId, 'DRC_CLIENT_ID'],
    [endpoint.clientSecret, 'DRC_CLIENT_SECRET'],
    [endpoint.submitPath, 'DRC_SUBMIT_PATH'],
  ];
  return checks.filter(([value]) => !value).map(([, name]) => name);
}

export interface SendCall extends SbdhMeta {
  ublXml: string;
}

export interface DrcConnector {
  checkLogin(): Promise<{ expiresInSeconds: number }>;
  send(call: SendCall): Promise<void>;
}

export interface ConnectorOptions {
  endpoint: EndpointSettings;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

const MAX_ERROR_TEXT = 200;

export function createDrcConnector(options: ConnectorOptions): DrcConnector {
  const { endpoint } = options;
  const fetchFn = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? 30_000;
  let token: { value: string; expiresAt: number } | null = null;

  const url = (base: string | undefined, path: string) =>
    `${String(base).replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;

  function assertConfigured(): void {
    const missing = missingSettings(endpoint);
    if (missing.length)
      throw new DrcError(`SAP DRC connection is not configured: set ${missing.join(', ')}.`);
  }

  async function request(target: string, init: RequestInit): Promise<Response> {
    try {
      return await fetchFn(target, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const reason =
        err instanceof Error && err.name === 'TimeoutError' ? 'timed out' : 'could not be reached';
      const host = (() => {
        try {
          return new URL(target).host;
        } catch {
          return 'invalid URL';
        }
      })();
      throw new DrcError(`SAP DRC (${host}) ${reason}.`, { retryable: true });
    }
  }

  async function accessToken(force = false): Promise<string> {
    if (!force && token && token.expiresAt > now()) return token.value;
    const basic = Buffer.from(`${endpoint.clientId}:${endpoint.clientSecret}`).toString('base64');
    const res = await request(endpoint.tokenUrl as string, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials',
    });
    const json = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
    if (!res.ok || !json.access_token) {
      throw new DrcError(
        `SAP DRC login failed (HTTP ${res.status}). Check DRC_TOKEN_URL, DRC_CLIENT_ID and DRC_CLIENT_SECRET (the BTP service key).`,
        { retryable: res.status >= 500 || res.status === 429, status: res.status },
      );
    }
    // Refresh a minute early.
    const lifetime = Math.max(60, Number(json.expires_in) || 3600 - 60);
    token = { value: json.access_token, expiresAt: now() + (lifetime - 60) * 1000 };
    return token.value;
  }

  return {
    async checkLogin() {
      assertConfigured();
      await accessToken(true);
      return { expiresInSeconds: Math.round(((token?.expiresAt ?? now()) - now()) / 1000) };
    },

    async send(call: SendCall) {
      assertConfigured();
      const envelope = soapEnvelope(
        wrapSbdh(call.ublXml, {
          root: call.root,
          customizationId: call.customizationId,
          sender: call.sender,
          receiver: call.receiver,
          instanceId: call.instanceId,
          createdAt: call.createdAt,
        }),
      );
      const target = url(endpoint.baseUrl, endpoint.submitPath);
      const attempt = async (): Promise<Response> =>
        request(target, {
          method: 'POST',
          headers: {
            'Content-Type': 'text/xml; charset=utf-8',
            SOAPAction: '""',
            Authorization: `Bearer ${await accessToken()}`,
          },
          body: envelope,
        });

      let res = await attempt();
      if (res.status === 401) {
        // The token was revoked early: log in once more.
        token = null;
        await accessToken(true);
        res = await attempt();
      }
      const text = await res.text().catch(() => '');
      const fault = soapFault(text);
      if (fault && ![401, 403, 404, 429].includes(res.status)) {
        throw new DrcRejection(
          `SAP DRC rejected the document: ${fault.messages
            .map((m) => m.message)
            .join(' | ')
            .slice(0, 1000)}`,
          fault.messages,
        );
      }
      if (!res.ok) {
        const hint =
          res.status === 403
            ? ' (the service key lacks the needed role)'
            : res.status === 404
              ? ' (check DRC_SUBMIT_PATH)'
              : '';
        throw new DrcError(
          `SAP DRC refused the request (HTTP ${res.status})${hint}.`.slice(0, MAX_ERROR_TEXT + 100),
          {
            retryable: res.status >= 500 || res.status === 429,
            status: res.status,
          },
        );
      }
      // Peppol Exchange answers "received" here; the outcome comes later as a push.
    },
  };
}
