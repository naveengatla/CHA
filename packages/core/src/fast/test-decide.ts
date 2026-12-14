import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fast, FastInput, FastResult } from './index';
import { FIXTURES } from './test-lines';
import { parseDockerfile } from '../understand/dockerfile';
import { loadProfiles } from '../knowledge/profiles';

const profiles = loadProfiles();
function input(dockerfileText: string, profileId: string | null = null, files: Record<string, string> = {}, root?: string): FastInput {
  root ??= fs.mkdtempSync(path.join(os.tmpdir(), 'cha-decide-'));
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(root, f), c);
  return { root, dockerfileText, dockerfile: parseDockerfile(dockerfileText), profile: profileId ? profiles.find(p => p.id === profileId)! : null, user: 'root' };
}
/** A registry stand-in: one fixed digest per image ref. */
const fake = async (ref: string) => 'sha256:' + createHash('sha256').update(ref).digest('hex');
const QUICK = { preferDistroless: false, quick: true };
const SETTINGS = [QUICK, { preferDistroless: true }];
const PY = 'FROM python:3.12.4\nWORKDIR /srv\nRUN apt-get update && apt-get install -y gcc libpq-dev curl\nCOPY requirements.txt .\nRUN pip install -r requirements.txt\nCOPY . .\nCMD ["gunicorn", "app:app"]\n';
const py = () => input(PY, 'python-web', { 'requirements.txt': 'flask\npsycopg2' });
const stages = (r: FastResult) => r.proposed.match(/^FROM /gm)!.length;
const keys = (r: FastResult, rule: string) => [...new Set(r.changes.filter(c => c.rule === rule && c.applied).map(c => c.key))];

test('decide undefined is unchanged', async () => {
  for (const [n, f] of FIXTURES.entries()) for (const s of SETTINGS) {
    const inp = input(f.df, f.profile, f.files, f.root);
    const a = await fast(inp, s, fake), b = await fast(inp, { ...s, decide: () => true }, fake);
    assert.equal(b.proposed, a.proposed, `fixture ${n}`);
    assert.deepEqual(b.changes, a.changes, `fixture ${n}`);
    assert.deepEqual(b.extraFiles, a.extraFiles, `fixture ${n}`);
  }
});

test('rejecting non-root removes USER', async () => {
  const r = await fast(py(), { ...QUICK, decide: k => !k.startsWith('non-root') }, fake);
  assert.doesNotMatch(r.proposed, /^USER /m);
  assert.doesNotMatch(r.proposed, /10001/);
  assert.equal(stages(r), 2);
  assert.equal(r.changes.find(c => c.rule === 'non-root')!.applied, false);
  assert.ok(r.changes.some(c => c.rule === 'multi-stage' && c.applied));
});

test('rejecting multi-stage gives in-place and keeps keys stable', async () => {
  const split = await fast(py(), QUICK, fake);
  const inPlace = await fast(py(), { ...QUICK, decide: k => k !== 'multi-stage' }, fake);
  assert.equal(stages(split), 2);
  assert.equal(stages(inPlace), 1);
  assert.equal(inPlace.changes.find(c => c.rule === 'multi-stage')!.applied, false);
  assert.ok(!inPlace.changes.some(c => c.rule === 'not-split'));
  for (const rule of ['non-root', 'os-updates', 'pin-base']) {
    assert.ok(keys(inPlace, rule).length, rule);
    assert.deepEqual(keys(inPlace, rule), keys(split, rule), rule);
  }
});

test('decide reuses stored pins and never calls resolve', async () => {
  const first = await fast(py(), QUICK, fake);
  assert.ok(Object.keys(first.pins).length);
  const second = await fast(py(), { ...QUICK, pins: first.pins, decide: k => k !== 'non-root' }, async () => { throw new Error('network'); });
  for (const d of Object.values(first.pins)) assert.ok(second.proposed.includes(d), d);
  assert.deepEqual(second.pins, first.pins);
});

test('secrets key includes names', async () => {
  const key = async (df: string) => (await fast(input(df), QUICK, async () => null)).changes.find(c => c.rule === 'secrets')!.key;
  assert.equal(await key('FROM debian:12\nENV API_TOKEN=x\nCMD ["x"]\n'), 'secrets:API_TOKEN');
  assert.equal(await key('FROM debian:12\nENV API_TOKEN=x\nENV DB_PASSWORD=y\nCMD ["x"]\n'), 'secrets:API_TOKEN,DB_PASSWORD');
});

test('rejecting a substitute base reuses stored pins for the base as written', async () => {
  const DOTNET = 'FROM mcr.microsoft.com/dotnet/sdk:8.0 AS build\nWORKDIR /src\nCOPY . .\nRUN dotnet publish -c Release -o /app\nFROM mcr.microsoft.com/dotnet/aspnet:8.0\nWORKDIR /app\nCOPY --from=build /app .\nENTRYPOINT ["dotnet", "Api.dll"]\n';
  const s = { preferDistroless: true };
  const first = await fast(input(DOTNET, 'dotnet-web'), s, fake);
  assert.ok(first.changes.some(c => c.key === 'runtime-base@runtime' && c.applied));
  const second = await fast(input(DOTNET, 'dotnet-web'), { ...s, pins: first.pins, decide: k => k !== 'runtime-base@runtime' }, async () => { throw new Error('network'); });
  assert.match(second.proposed, new RegExp(`^FROM mcr\\.microsoft\\.com/dotnet/aspnet:8\\.0@${await fake('mcr.microsoft.com/dotnet/aspnet:8.0')}$`, 'm'));
  assert.ok(!second.changes.some(c => /Digest not checked/.test(c.reason)));
});

test('rejecting every key gives the original', async () => {
  for (const [n, f] of FIXTURES.entries()) for (const s of SETTINGS) {
    const inp = input(f.df, f.profile, f.files, f.root);
    if (!(await fast(inp, s, fake)).changes.some(c => c.applied)) continue;   // nothing to reject
    const r = await fast(inp, { ...s, decide: () => false }, fake);
    assert.equal(r.proposed, f.df, `fixture ${n}`);
    assert.deepEqual(r.extraFiles, {}, `fixture ${n}`);
    assert.ok(!r.changes.some(c => c.applied), `fixture ${n}`);
  }
});
