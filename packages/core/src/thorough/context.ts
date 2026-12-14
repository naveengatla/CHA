import fs from 'node:fs';
import path from 'node:path';

export interface OwnerCheck { method: 'GET' | 'POST' | 'PUT'; path: string; body?: string; contentType?: string; expectStatus: number; expectText?: string }
/** What the owner tells CHA about the app (`.cha/context.json` next to the Dockerfile). */
export interface OwnerContext { needsShell?: boolean; needsPackageManager?: boolean; mustRunAsRoot?: boolean; check?: OwnerCheck }

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
// No control characters: the values go into an HTTP request line and headers.
const plain = (v: unknown) => typeof v === 'string' && !/[\x00-\x1f\x7f]/.test(v);

/** Check an owner context; throws naming the first bad field. */
export function validateContext(v: unknown, where = 'Owner context'): OwnerContext {
  const bad = (field: string, want: string): never => { throw new Error(`${where}: "${field}" ${want}.`); };
  if (!isObj(v)) return bad('(top level)', 'must be an object');
  for (const k of Object.keys(v)) {
    if (!['needsShell', 'needsPackageManager', 'mustRunAsRoot', 'check'].includes(k)) bad(k, 'is not a known field (needsShell, needsPackageManager, mustRunAsRoot, check)');
    if (k !== 'check' && typeof v[k] !== 'boolean') bad(k, 'must be true or false');
  }
  if (v.check !== undefined) {
    const c = v.check;
    if (!isObj(c)) return bad('check', 'must be an object');
    for (const k of Object.keys(c)) if (!['method', 'path', 'body', 'contentType', 'expectStatus', 'expectText'].includes(k)) bad(`check.${k}`, 'is not a known field');
    if (!['GET', 'POST', 'PUT'].includes(c.method as string)) bad('check.method', 'must be GET, POST or PUT');
    if (typeof c.path !== 'string' || !/^\/[\w\-./~%?=&+,:@]*$/.test(c.path)) bad('check.path', 'must be a URL path starting with /');
    if (!Number.isInteger(c.expectStatus) || (c.expectStatus as number) < 100 || (c.expectStatus as number) > 599) bad('check.expectStatus', 'must be an HTTP status such as 200');
    const text = (v: unknown) => typeof v === 'string' && !v.includes('\0');
    if (c.body !== undefined && !text(c.body)) bad('check.body', 'must be text (no NUL characters)');
    if (c.contentType !== undefined && !plain(c.contentType)) bad('check.contentType', 'must be one line of text');
    if (c.expectText !== undefined && !text(c.expectText)) bad('check.expectText', 'must be text (no NUL characters)');
    // BusyBox wget prints no body for an error status: the text could never be found.
    if (c.expectText !== undefined && (c.expectStatus as number) >= 300) bad('check.expectText', 'can only be checked when expectStatus is below 300');
  }
  return v as OwnerContext;
}

/** `.cha/context.json` in the Dockerfile's folder; none means no owner context. */
export function readContext(dockerfileDir: string): OwnerContext {
  const file = path.join(dockerfileDir, '.cha', 'context.json');
  if (!fs.existsSync(file)) return {};
  let v: unknown;
  try { v = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`${file} is not valid JSON: ${(e as Error).message}`); }
  return validateContext(v, file);
}
