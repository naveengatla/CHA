import test from 'node:test';
import assert from 'node:assert/strict';
import { lookupImage, splitRef, relevantTags } from './lookup';
import type { Runner } from './run';

const D = 'sha256:' + 'a'.repeat(64);
const runner = (ok: boolean): Runner => async () => ({ code: ok ? 0 : 1, stdout: ok ? `Name: x\nDigest: ${D}\n` : '', stderr: '', timedOut: false, truncated: false, notFound: false });
const res = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

test('splitRef names the registry and repository', () => {
  assert.deepEqual(splitRef('node:22'), { registry: 'docker.io', repo: 'library/node' });
  assert.deepEqual(splitRef('gcr.io/distroless/nodejs22-debian13:nonroot'), { registry: 'gcr.io', repo: 'distroless/nodejs22-debian13' });
  assert.deepEqual(splitRef('dhi.io/static@' + D), { registry: 'dhi.io', repo: 'static' });
});

test('lookupImage: Docker Hub tags via the anonymous token flow, digest via docker, no credentials sent', async () => {
  const calls: { url: string; auth?: string }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    calls.push({ url, auth });
    if (url.startsWith('https://auth.docker.io/')) return res(200, { token: 'anon' });
    return auth ? res(200, { tags: ['22', '22-slim'] }) : res(401, {}, { 'www-authenticate': 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io"' });
  }) as typeof fetch;
  const r = await lookupImage('node:22', runner(true), fetchFn);
  assert.deepEqual(r, { exists: true, digest: D, tags: ['22-slim', '22'], totalTags: 2 });
  assert.equal(calls[0].url, 'https://registry-1.docker.io/v2/library/node/tags/list');
  assert.match(calls[1].url, /scope=repository%3Alibrary%2Fnode%3Apull/);
  assert.equal(calls[0].auth, undefined);
  assert.equal(calls[2].auth, 'Bearer anon');
});

test('lookupImage: dhi.io and other registries say the tag list needs login; the digest check still runs', async () => {
  let fetched = false;
  const r = await lookupImage('dhi.io/node:22', runner(true), (async () => { fetched = true; return res(200, {}); }) as unknown as typeof fetch);
  assert.deepEqual(r, { exists: true, digest: D, error: 'tag list needs login' });
  assert.equal(fetched, false);
});

test('IP-address hosts, localhost and hosts with a port are refused before any call', async () => {
  let called = false;
  const r0 = (async () => { called = true; return { code: 0, stdout: '', stderr: '', timedOut: false, truncated: false, notFound: false }; }) as Runner;
  const f0 = (async () => { called = true; return res(200, {}); }) as unknown as typeof fetch;
  for (const ref of ['10.0.0.5/app:1', '169.254.169.254/x:1', 'localhost/x:1', 'registry.example:5000/x:1', '[::1]/x:1', 'LOCALHOST/x',
    'localhost./x:1', 'foo.localhost/x:1', 'foo.localhost./x', '127.1/x:1', '2130706433/x', '0x7f000001/x:1', '0X7F.1/x']) {
    const r = await lookupImage(ref, r0, f0);
    assert.deepEqual([r.exists, r.error], [false, 'registry not allowed (IP address, localhost or port)'], ref);
  }
  assert.equal(called, false);
});

test('fix4/5: the digest call has a 10 s timeout; tag fetches stop when the run is cancelled', async () => {
  let timeoutMs: number | undefined;
  const r0 = (async (_c: string, _a: string[], o?: { timeoutMs?: number }) => { timeoutMs = o?.timeoutMs; return { code: 1, stdout: '', stderr: '', timedOut: false, truncated: false, notFound: false }; }) as Runner;
  const ac = new AbortController();
  let seen: AbortSignal | undefined;
  const f0 = (async (_u: string, init?: RequestInit) => { seen = init?.signal ?? undefined; ac.abort(); throw new Error('aborted'); }) as unknown as typeof fetch;
  await lookupImage('node:22', r0, f0, ac.signal);
  assert.equal(timeoutMs, 10_000);
  assert.equal(seen?.aborted, true, 'the fetch signal follows the run signal');
});

test('lookupImage: a missing image, a network failure, and a ref that looks like an option', async () => {
  const r = await lookupImage('mcr.microsoft.com/dotnet/aspnet:99', runner(false), (async () => { throw new Error('timeout'); }) as unknown as typeof fetch);
  assert.equal(r.exists, false);
  assert.match(r.error!, /unavailable \(timeout\)/);
  let ran = false;
  const bad = await lookupImage('--help', (async () => { ran = true; return { code: 0, stdout: '', stderr: '', timedOut: false, truncated: false, notFound: false }; }) as Runner);
  assert.deepEqual([bad.exists, bad.error, ran], [false, 'not an image reference', false]);
});

test('relevantTags keeps the requested version line (or the filter), newest first, at most 30', () => {
  const all = ['0', 'latest', 'wheezy', '20', '22', '22.1.0', '22.11.0', '22-slim', '220', 'current', ...Array.from({ length: 50 }, (_, i) => `22.${i}.0-alpine`)];
  const t = relevantTags(all, 'node:22');
  assert.equal(t.length, 30);
  assert.ok(t.every(x => x === '22' || x.startsWith('22.') || x.startsWith('22-')));
  assert.equal(t[0], '22.49.0-alpine');
  assert.deepEqual(relevantTags(all, 'node:22', 'slim'), ['22-slim']);
  assert.deepEqual(relevantTags(['latest', 'nonroot', 'debug-nonroot', 'debug'], 'gcr.io/distroless/static:nonroot'), ['nonroot', 'debug-nonroot']);
});

test('relevantTags ranks same minor and variant, and drops Windows, arch and hash tags', () => {
  const all = ['3.16.0a1-slim', '3.12.8-slim', '3.12-slim-bookworm', 'windowsservercore-ltsc2022', 'nonroot-s390x-abc123', '3.12.8-slim-arm64v8', '3.12.7-slim', '3.12.8', 'latest'];
  const t = relevantTags(all, 'python:3.12-slim');
  assert.ok(t.slice(0, 3).every(x => x.startsWith('3.12') && x.includes('slim')), t.join());
  assert.ok(!t.some(x => /windows|s390x|arm64v8|abc123/.test(x)), t.join());
  const f = relevantTags(['22-trixie-slim', '22.11-trixie-slim', '24.22-trixie-slim', 'x22-trixie-slim'], 'node:22', '22-trixie-slim');
  assert.deepEqual(f.sort(), ['22-trixie-slim', '22.11-trixie-slim']);
});

test('a version-only filter does not match a longer number', () => {
  assert.deepEqual(relevantTags(['22', '22.1', '220-slim', '22-slim'], 'node:22', '22').sort(), ['22', '22-slim', '22.1']);
});
