// Local SAP DRC stand-in for development: npm run drc:mock -- <clientId> <clientSecret> [port]
// It accepts the token request and the send call, and records what it receives. Never use it in production.
import { createMockDrc, listenMock } from '../drc/mockDrc.js';

const [clientId, clientSecret, port = '4010'] = process.argv.slice(2);
if (!clientId || !clientSecret) {
  process.stderr.write('Usage: npm run drc:mock -- <clientId> <clientSecret> [port]\n');
  process.exit(1);
}
const mock = createMockDrc({ clientId, clientSecret });
const { baseUrl } = await listenMock(mock, Number(port));
process.stdout.write(
  `Mock SAP DRC listening on ${baseUrl}\nToken URL: ${baseUrl}/oauth/token\nSend path: /cxf/PeppolSendDocumentTest\n`,
);
