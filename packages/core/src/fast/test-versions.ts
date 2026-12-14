import test from 'node:test';
import assert from 'node:assert/strict';
import { parseImageRef, compatibleTag, resolveDigest, withDigest } from './versions';

test('parseImageRef splits registry, repo, tag and digest', () => {
  assert.deepEqual(parseImageRef('node:22-slim'), { repo: 'node', tag: '22-slim' });
  assert.deepEqual(parseImageRef('gcr.io/distroless/nodejs22-debian13:nonroot'), { repo: 'gcr.io/distroless/nodejs22-debian13', tag: 'nonroot' });
  assert.deepEqual(parseImageRef('localhost:5000/app@sha256:' + 'a'.repeat(64)), { repo: 'localhost:5000/app', digest: 'sha256:' + 'a'.repeat(64) });
  assert.deepEqual(parseImageRef('python'), { repo: 'python' });
});

test('compatibleTag floats within the major or the minor, keeping the variant suffix', () => {
  assert.equal(compatibleTag('22.3.0', 'major'), '22');
  assert.equal(compatibleTag('22.3.0-bookworm-slim', 'major'), '22-bookworm-slim');
  assert.equal(compatibleTag('3.12.4-slim-bookworm', 'minor'), '3.12-slim-bookworm');
  assert.equal(compatibleTag('3.12', 'minor'), '3.12');
  assert.equal(compatibleTag('1.23.4', 'minor'), '1.23');
});

test('compatibleTag leaves non-version tags alone', () => {
  assert.equal(compatibleTag('latest', 'major'), null);
  assert.equal(compatibleTag('nonroot', 'major'), null);
  assert.equal(compatibleTag(undefined, 'major'), null);
});

test('resolveDigest reads the digest from docker buildx imagetools inspect', async () => {
  const d = 'sha256:' + 'b'.repeat(64);
  const runner = async (cmd: string, args: string[]) => ({ code: 0, stdout: `Name: docker.io/library/node:22\nMediaType: application/vnd.oci.image.index.v1+json\nDigest:    ${d}\n`, stderr: '', timedOut: false, truncated: false, notFound: false });
  assert.equal(await resolveDigest('node:22', runner), d);
});

test('resolveDigest returns null when the lookup fails (offline, private registry)', async () => {
  const runner = async () => ({ code: 1, stdout: '', stderr: 'no route', timedOut: false, truncated: false, notFound: false });
  assert.equal(await resolveDigest('node:22', runner), null);
});

test('withDigest replaces any existing digest', () => {
  const d = 'sha256:' + 'c'.repeat(64);
  assert.equal(withDigest('node:22@sha256:' + 'a'.repeat(64), d), `node:22@${d}`);
  assert.equal(withDigest('node:22', d), `node:22@${d}`);
});
