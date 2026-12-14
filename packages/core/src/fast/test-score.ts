import test from 'node:test';
import assert from 'node:assert/strict';
import { score } from './score';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fast, Change } from './index';
import { parseDockerfile } from '../understand/dockerfile';

const c = (rule: string, applied = true, title = rule): Change => ({ rule, title, reason: '', tested: false, applied });

test('no changes scores 100', () => assert.equal(score([]), 100));

test('root, one stage, unpatched, two unpinned FROMs and setuid score 40', () => {
  assert.equal(score([c('non-root'), c('multi-stage'), c('os-updates'), c('pin-base', true, 'a'), c('pin-base', true, 'b'), c('setuid')]), 40);
});

test('pins cost at most 10', () => {
  assert.equal(score(['a', 'b', 'c'].map(t => c('pin-base', true, t))), 90);
});

test('a suggestion that is not applied costs nothing', () => assert.equal(score([c('root-owned-app', false)]), 100));

test('secrets cost 15 each even though they are not applied', () => {
  assert.equal(score([c('secrets', false, 'Secrets in ENV: X'), c('secrets', false, 'Secret build args: Y')]), 70);
});

test('other applied changes cost 2; the score never goes below 0', () => {
  assert.equal(score([c('apt-get')]), 98);
  assert.equal(score(Array.from({ length: 80 }, (_, i) => c('x', true, String(i)))), 0);
});

// Real fast() output, so WEIGHT stays tied to real rule ids and the score does not depend on being online.
const DIGEST = 'sha256:' + 'd'.repeat(64);
async function scoreOf(df: string, resolve: (ref: string) => Promise<string | null>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-score-'));
  const r = await fast({ root, dockerfileText: df, dockerfile: parseDockerfile(df), profile: null, user: 'root' }, { preferDistroless: false, quick: true }, resolve);
  return score(r.changes);
}
const DF = 'FROM node:22\nWORKDIR /app\nCOPY . .\nCMD ["node", "app.js"]\n';

test('an unpinned FROM scores the same offline and online, and below 100', async () => {
  const offline = await scoreOf(DF, async () => null), online = await scoreOf(DF, async () => DIGEST);
  assert.equal(offline, online);
  assert.ok(offline < 100);
});

test('a FROM already pinned by digest costs nothing for pins', async () => {
  const pinned = DF.replace('node:22', 'node:22@' + DIGEST);
  const a = await scoreOf(pinned, async () => DIGEST), b = await scoreOf(pinned, async () => null);
  assert.equal(a, (await scoreOf(DF, async () => DIGEST)) + 5);
  assert.equal(b, a);
});

test('a patch tag already pinned by digest scores the same online (tag widened) and offline', async () => {
  const pinned = DF.replace('node:22', 'node:22.11.0@' + DIGEST);
  const online = await scoreOf(pinned, async () => 'sha256:' + 'e'.repeat(64)), offline = await scoreOf(pinned, async () => null);
  assert.equal(online, offline);
});

test('a digest refresh (pin-refresh) costs nothing', () => assert.equal(score([c('pin-refresh', true, 'Update the digest of x')]), 100));

test('root costs 20 even when only suggested', () => assert.ok(score([c('non-root', false)]) <= 80));
