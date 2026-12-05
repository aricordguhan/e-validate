// TEMPORARY driver: node zz/driver.ts tests/<file>.test.ts  -> copies it next to itself with the shim import.
import { copyFileSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const file = process.argv[2]!;
const base = path.basename(file, '.test.ts');
const copy = path.join(path.dirname(file), `zz_${base}.test.ts`);
const rel = path.relative(path.dirname(path.resolve(copy)), path.resolve("zz/shim.js")).split(path.sep).join("/");
const src = readFileSync(file, 'utf8').replace(/from 'vitest'/g, `from '${rel.startsWith(".") ? rel : "./" + rel}'`);
writeFileSync(copy, src);
process.on('exit', () => {
  try { unlinkSync(copy); } catch { /* gone */ }
});
const shim = await import('./shim.js');
await import(pathToFileURL(path.resolve(copy)).href);
const result = await shim.runRoot();
console.log(`\n${file}: ${result.passed} passed, ${result.failed} failed`);
process.exit(result.failed ? 1 : 0);
