// Runtime settings for the SAP DRC integration, read once from config.ts and passed to the services.
// Nothing here reads process.env.
export interface DrcEndpoint {
  baseUrl?: string;
  tokenUrl?: string;
  clientId?: string;
  clientSecret?: string;
}

export interface DrcRuntime {
  // Push endpoint: an empty token or an empty systemid list refuses every push.
  pushToken: string;
  pushSystemIds: string[];
  // Optional HTTP Basic auth on the push. Both empty: not required. Both set: every push needs a matching header.
  pushUser: string;
  pushPassword: string;
  uuidMode: 'hash' | 'instance';
  submitPath: string;
  // Values from the environment, used for any company that has none of its own.
  fallback: DrcEndpoint;
  // Tests replace fetch with a mock; production leaves it undefined.
  fetchImpl?: typeof fetch;
}

export const DEFAULT_SUBMIT_PATH = '/cxf/PeppolSendDocumentTest';

export const defaultDrcRuntime: DrcRuntime = {
  pushToken: '',
  pushSystemIds: [],
  pushUser: '',
  pushPassword: '',
  uuidMode: 'hash',
  submitPath: DEFAULT_SUBMIT_PATH,
  fallback: {},
};
