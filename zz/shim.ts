// TEMPORARY test shim (deleted before commit): runs Vitest-style suites under tsx, because the installed
// Vitest worker crashes on this machine. Assertions use Vitest's own expect.
import { expect } from 'vitest';
export { expect };
type Fn = () => unknown;
interface Suite {
  name: string;
  tests: { name: string; fn: Fn }[];
  before: Fn[];
  after: Fn[];
  beforeEach: Fn[];
  afterEach: Fn[];
  kids: Suite[];
}
const newSuite = (name: string): Suite => ({ name, tests: [], before: [], after: [], beforeEach: [], afterEach: [], kids: [] });
export const root = newSuite('');
let cur = root;
export function describe(name: string, fn: () => void) {
  const s = newSuite(name);
  cur.kids.push(s);
  const prev = cur;
  cur = s;
  fn();
  cur = prev;
}
export function it(name: string, fn: Fn) {
  cur.tests.push({ name, fn });
}
export const test = it;
export function beforeAll(fn: Fn) {
  cur.before.push(fn);
}
export function afterAll(fn: Fn) {
  cur.after.push(fn);
}
export function beforeEach(fn: Fn) {
  cur.beforeEach.push(fn);
}
export function afterEach(fn: Fn) {
  cur.afterEach.push(fn);
}
export function vi(): never {
  throw new Error('vi is not supported by the shim');
}
const withTimeout = <T>(p: Promise<T> | T, ms: number, label: string): Promise<T> =>
  Promise.race([
    Promise.resolve(p),
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timeout: ${label}`)), ms)),
  ]);
export async function runRoot(): Promise<{ passed: number; failed: number; failures: string[] }> {
  const out = { passed: 0, failed: 0, failures: [] as string[] };
  const walk = async (s: Suite, path: string[], befores: Fn[], afters: Fn[], eachB: Fn[], eachA: Fn[]) => {
    const here = s.name ? [...path, s.name] : path;
    const allEachB = [...eachB, ...s.beforeEach];
    const allEachA = [...s.afterEach, ...eachA];
    for (const b of s.before) await withTimeout(b(), 60_000, `beforeAll ${here.join(' > ')}`);
    for (const t of s.tests) {
      const label = [...here, t.name].join(' > ');
      try {
        for (const b of allEachB) await withTimeout(b(), 30_000, 'beforeEach');
        await withTimeout(t.fn(), 60_000, label);
        for (const a of allEachA) await withTimeout(a(), 30_000, 'afterEach');
        out.passed++;
        console.log(`PASS  ${label}`);
      } catch (err) {
        out.failed++;
        const msg = err instanceof Error ? err.message.split('\n').slice(0, 6).join(' | ') : String(err);
        out.failures.push(`${label}: ${msg}`);
        console.log(`FAIL  ${label}\n      ${msg}`);
      }
    }
    for (const k of s.kids) await walk(k, here, [], [], allEachB, allEachA);
    for (const a of s.after) await withTimeout(a(), 60_000, `afterAll ${here.join(' > ')}`);
  };
  await walk(root, [], [], [], [], []);
  return out;
}
