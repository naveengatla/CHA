import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { overview } from './overview';

function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-overview-'));
  fs.mkdirSync(path.join(root, 'web'));
  fs.writeFileSync(path.join(root, 'web', 'Dockerfile'), 'FROM node:22\nWORKDIR /app\nCOPY . .\nCMD ["node","server.js"]\n');
  fs.writeFileSync(path.join(root, 'web', 'package.json'), '{}');
  fs.mkdirSync(path.join(root, 'broken'));
  fs.writeFileSync(path.join(root, 'broken', 'Dockerfile'), '# nothing here\n');
  return root;
}

test('overview lists every Dockerfile with workload, base and Fast fixes, without Docker or network', async () => {
  const rows = await overview(repo());
  assert.deepEqual(rows.map(r => r.dockerfile), ['broken/Dockerfile', 'web/Dockerfile']);
  const web = rows[1];
  assert.equal(web.workload, 'Node.js web app');
  assert.equal(web.base, 'node:22');
  assert.equal(web.user, 'root');
  assert.ok(web.fixes.length > 0);
  assert.ok(web.fixes.every(f => !/digest/i.test(f)));   // offline: no pin claimed
  assert.match(rows[0].error!, /no FROM line/);           // one bad Dockerfile never hides the others
});

test('the sidebar fixes are the Quick harden ones (slim only, never distroless)', async () => {
  const web = (await overview(repo()))[1];
  assert.ok(web.fixes.some(f => /node:22-\S*slim/.test(f)), web.fixes.join(' | '));
  assert.ok(!web.fixes.some(f => /distroless/.test(f)), web.fixes.join(' | '));
});

test('overview attaches the newest saved scan for that Dockerfile', async () => {
  const root = repo();
  const save = (id: string, o: object) => {
    fs.mkdirSync(path.join(root, '.cha', 'runs', id), { recursive: true });
    fs.writeFileSync(path.join(root, '.cha', 'runs', id, 'understand.json'), JSON.stringify(o));
  };
  save('2026-01-01', { dockerfile: 'web/Dockerfile', when: '2026-01-01T00:00:00Z', sizeBytes: 1, critical: 9, high: 9, user: 'root' });
  save('2026-02-01', { dockerfile: 'web/Dockerfile', when: '2026-02-01T00:00:00Z', sizeBytes: 2, critical: 1, high: 3, user: 'root' });
  save('2026-03-01', { dockerfile: 'other/Dockerfile', when: '2026-03-01T00:00:00Z', sizeBytes: 3, critical: 0, high: 0, user: 'x' });
  fs.mkdirSync(path.join(root, '.cha', 'runs', 'junk'));
  fs.writeFileSync(path.join(root, '.cha', 'runs', 'junk', 'understand.json'), 'not json');
  const web = (await overview(root)).find(r => r.dockerfile === 'web/Dockerfile')!;
  assert.deepEqual(web.lastScan, { dockerfile: 'web/Dockerfile', when: '2026-02-01T00:00:00Z', sizeBytes: 2, critical: 1, high: 3, user: 'root' });
});

test('overview: an accepted Deep harden recommendation shows its own numbers; an edited Dockerfile marks the run as outdated', async () => {
  const { textHash } = await import('./understand/dockerfile');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-ov-'));
  const original = 'FROM node:22\nCOPY . /app\nCMD ["node","/app/server.js"]\n';
  const proposed = 'FROM node:22-slim\nCOPY . /app\nUSER node\nCMD ["node","/app/server.js"]\n';
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"x","dependencies":{"express":"4"}}');
  fs.mkdirSync(path.join(root, '.cha', 'runs', 'r1'), { recursive: true });
  fs.writeFileSync(path.join(root, '.cha', 'runs', 'r1', 'understand.json'), JSON.stringify({ dockerfile: 'Dockerfile', when: '2026-12-01T00:00:00Z', sizeBytes: 1_600_000_000, critical: 19, high: 146, user: 'root',
    textHash: textHash(original), winner: { name: 'slim-runtime', sizeBytes: 200_000_000, critical: 0, high: 3, user: 'node', textHash: textHash(proposed) } }));
  fs.writeFileSync(path.join(root, 'Dockerfile'), proposed.replace(/\n/g, '\r\n'));   // line endings do not matter
  let [r] = await overview(root);
  assert.deepEqual([r.lastScan?.state, r.lastScan?.critical, r.lastScan?.sizeBytes], ['accepted', 0, 200_000_000]);
  fs.writeFileSync(path.join(root, 'Dockerfile'), proposed + 'EXPOSE 3000\n');
  [r] = await overview(root);
  assert.deepEqual([r.lastScan?.state, r.lastScan?.critical], ['changed', 19]);
  fs.writeFileSync(path.join(root, 'Dockerfile'), original);
  [r] = await overview(root);
  assert.equal(r.lastScan?.state, undefined);
});

test('overview with { fast: false } skips Quick: no fixes or score, the rest as usual', async () => {
  const rows = await overview(repo(), undefined, { fast: false });
  const web = rows.find(r => r.dockerfile === 'web/Dockerfile')!;
  assert.deepEqual([web.workload, web.base, web.user, web.fixes, web.score], ['Node.js web app', 'node:22', 'root', [], undefined]);
  assert.match(rows.find(r => r.dockerfile === 'broken/Dockerfile')!.error!, /no FROM line/);
});

test('overview looks for .dockerignore next to the Dockerfile', async () => {
  const root = repo();
  fs.writeFileSync(path.join(root, 'web', '.dockerignore'), 'node_modules\n');
  const web = (await overview(root)).find(r => r.dockerfile === 'web/Dockerfile')!;
  assert.ok(!web.fixes.some(f => /\.dockerignore/.test(f)));
});
