// Replays a saved push to the local API: npm run drc:replay -- <file.xml> <pushUrl> <token> <systemId>
import { readFileSync } from 'node:fs';

const [file, url, token, systemId] = process.argv.slice(2);
if (!file || !url || !token || !systemId) {
  process.stderr.write('Usage: npm run drc:replay -- <file.xml> <pushUrl> <token> <systemId>\n');
  process.exit(1);
}
// The file is the operator's own choice on the command line (a dev tool, not a web route).
// eslint-disable-next-line security/detect-non-literal-fs-filename
const payload = readFileSync(file, 'utf8');
const res = await fetch(`${url.replace(/\/+$/, '')}/${token}`, {
  method: 'POST',
  headers: { 'Content-Type': 'text/xml; charset=utf-8', systemid: systemId },
  body: payload,
});
process.stdout.write(`HTTP ${res.status}\n${await res.text()}\n`);
