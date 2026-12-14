import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planCleanup, removeCleanup, autoCleanup, CleanupPlan } from './cleanup';
import { save } from './decisions';
import { setCacheDir } from './understand/scan';
import type { Runner, RunResult } from './docker/run';

setCacheDir(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cha-cleanup-key-')), 'scan-cache'));   // records are signed: the key stays out of the real home folder

const A = 'a/Dockerfile', B = 'b/Dockerfile';
const OWNER = ['cha-candidate:2026-12-06t05-53-38-287z-ai-minimal-repaired', 'cha-candidate:2026-12-06t06-00-03-285z-ai-minimal-repaired'];
const run = (df: string, n: number, marked = true) => ({ dir: `/p/.cha/runs/r${n}`, dockerfile: df, when: `2026-12-0${n}`, winnerImage: `cha-candidate:r${n}-slim`, bytes: 10, marked });
const img = (ref: string) => ({ ref, bytes: 100 });

test('keeps latest and accepted per dockerfile', () => {
  const runs = [run(A, 1), run(A, 2), run(A, 3), run(B, 4)];
  const p = planCleanup({ runs, images: runs.map(r => img(r.winnerImage)), accepted: ['/p/.cha/runs/r1', 'cha-candidate:r1-slim'], keep: [] });
  assert.deepEqual(p.images.map(i => i.ref), ['cha-candidate:r2-slim']);
  assert.deepEqual(p.runs, []);
  assert.equal(p.totalBytes, 100);
});

test('keeps 5 newest run folders', () => {
  const runs = [7, 1, 6, 2, 5, 3, 4].map(n => ({ ...run(A, n), winnerImage: undefined }));
  const p = planCleanup({ runs, images: [], accepted: [], keep: [] });
  assert.deepEqual(p.runs.map(r => r.dir).sort(), ['/p/.cha/runs/r1', '/p/.cha/runs/r2']);
  assert.equal(p.totalBytes, 20);
});

test('plan never selects protected images', () => {
  const runs = [run(A, 1), run(A, 2), run(A, 3), { ...run(A, 4), winnerImage: 'python:3.12-slim' }, run(A, 5)];
  const images = [...runs.map(r => img(r.winnerImage)), ...OWNER.map(img), img('python:3.12-slim'), img('cha-original:r9')];
  const p = planCleanup({ runs, images, accepted: ['/p/.cha/runs/r2', 'cha-candidate:r2-slim'], keep: ['cha-candidate:r3-slim', ...OWNER] });
  assert.deepEqual(p.images.map(i => i.ref), ['cha-candidate:r1-slim']);
  // Even listed by no keep at all, images no run created and base images are never selected.
  const bare = planCleanup({ runs, images, accepted: [], keep: [] });
  for (const ref of [...OWNER, 'python:3.12-slim', 'cha-original:r9', 'cha-candidate:r5-slim']) assert.ok(!bare.images.some(i => i.ref === ref), ref);
});

test('an accepted run older than the 5 newest keeps its folder and image', () => {
  const runs = [1, 2, 3, 4, 5, 6, 7].map(n => run(A, n));
  const p = planCleanup({ runs, images: runs.map(r => img(r.winnerImage)), accepted: ['/p/.cha/runs/r1', 'cha-candidate:r1-slim'], keep: [], scope: A, auto: true });
  assert.deepEqual(p.runs.map(r => r.dir), ['/p/.cha/runs/r2']);
  assert.ok(!p.images.some(i => i.ref === 'cha-candidate:r1-slim'));
});

test('automatic plan touches only marked runs of its Dockerfile', () => {
  const runs = [run(A, 1, false), run(A, 2), run(A, 3), run(A, 4), run(A, 5), run(A, 6), run(A, 7), run(B, 8), run(B, 9)];
  const p = planCleanup({ runs, images: runs.map(r => img(r.winnerImage)), accepted: [], keep: [], scope: A, auto: true });
  assert.deepEqual(p.images.map(i => i.ref).sort(), ['cha-candidate:r2-slim', 'cha-candidate:r3-slim', 'cha-candidate:r4-slim', 'cha-candidate:r5-slim', 'cha-candidate:r6-slim']);
  assert.deepEqual(p.runs.map(r => r.dir), ['/p/.cha/runs/r2']);   // r1 is older but has no marker
  // The manual command (no scope, not auto) may select the unmarked run too.
  const all = planCleanup({ runs, images: runs.map(r => img(r.winnerImage)), accepted: [], keep: [] });
  assert.ok(all.images.some(i => i.ref === 'cha-candidate:r1-slim') && all.runs.some(r => r.dir === '/p/.cha/runs/r1'));
  assert.ok(all.images.some(i => i.ref === 'cha-candidate:r8-slim') && !all.images.some(i => i.ref === 'cha-candidate:r9-slim'));
});

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '', timedOut: false, truncated: false, notFound: false });

test('removal runs docker image rm without force, and goes on when Docker refuses', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-cl-'));
  const dir = path.join(root, '.cha', 'runs', 'r1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'report.json'), '{}');
  const calls: string[][] = [], log: string[] = [];
  const runner: Runner = async (cmd, args) => { calls.push([cmd, ...args]); return args[2] === 'cha-candidate:busy' ? { ...ok(), code: 1, stderr: 'image is being used by running container' } : ok(); };
  const plan: CleanupPlan = { images: [{ ref: 'cha-candidate:busy', bytes: 1, why: '' }, { ref: 'cha-candidate:old', bytes: 1, why: '' }, { ref: 'python:3.12-slim', bytes: 1, why: '' }],
    runs: [{ dir, bytes: 1 }, { dir: root, bytes: 1 }], totalBytes: 5 };
  await removeCleanup(root, plan, runner, l => log.push(l));
  assert.deepEqual(calls, [['docker', 'image', 'rm', 'cha-candidate:busy'], ['docker', 'image', 'rm', 'cha-candidate:old']]);
  assert.ok(!fs.existsSync(dir));
  assert.ok(fs.existsSync(root), 'only folders inside .cha/runs are removed');
  assert.ok(log.some(l => l.includes('cha-candidate:busy') && l.includes('being used')), log.join('\n'));
});

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-cl-'));
  const runDir = (id: string, df: string, image: string, marked = true) => {
    const dir = path.join(root, '.cha', 'runs', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ ...(marked ? { cleanupV: 1 } : {}), understand: { dockerfilePath: path.join(root, df) }, winner: { image } }));
  };
  return { root, runDir };
}

test('automatic cleanup reads runs and decisions from disk and keeps the accepted run', async () => {
  const { root, runDir } = project();
  runDir('2026-12-01', 'svc/Dockerfile', 'cha-candidate:old-unmarked', false);
  runDir('2026-12-02', 'svc/Dockerfile', 'cha-candidate:accepted');
  runDir('2026-12-03', 'svc/Dockerfile', 'cha-candidate:older');
  runDir('2026-12-04', 'svc/Dockerfile', 'cha-candidate:latest');
  runDir('2026-12-05', 'other/Dockerfile', 'cha-candidate:other-old');
  runDir('2026-12-06', 'other/Dockerfile', 'cha-candidate:other-new');
  save(root, { dockerfile: 'svc/Dockerfile', original: '', written: '', pins: {}, changes: {}, extra: {}, deep: { run: '2026-12-02', recipe: 'whole', decision: 'accepted', parts: {}, verified: true } });
  const removed: string[] = [];
  const runner: Runner = async (_cmd, args) => {
    if (args[1] === 'ls') return ok(['old-unmarked', 'accepted', 'older', 'latest', 'other-old', 'other-new'].map(t => `cha-candidate:${t}\t1.24GB`).concat(OWNER.map(r => `${r}\t332MB`), 'python:3.12\t1.64GB').join('\n') + '\n');
    removed.push(args[2]);
    return ok();
  };
  const log: string[] = [];
  await autoCleanup(root, 'svc/Dockerfile', [], runner, l => log.push(l));
  assert.deepEqual(removed, ['cha-candidate:older']);
  assert.ok(log.some(l => l.includes('1240 MB')), log.join('\n'));
});

test('a bad file in .cha/decisions is skipped and logged; the other records still protect their runs', async () => {
  const { root, runDir } = project();
  for (const [id, tag] of [['2026-12-01', 'a'], ['2026-12-02', 'accepted'], ['2026-12-03', 'c'], ['2026-12-04', 'latest']]) runDir(id, 'svc/Dockerfile', `cha-candidate:${tag}`);
  save(root, { dockerfile: 'svc/Dockerfile', original: '', written: '', pins: {}, changes: {}, extra: {}, deep: { run: '2026-12-02', recipe: 'whole', decision: 'accepted', parts: {}, verified: true } });
  const dir = path.join(root, '.cha', 'decisions');
  fs.writeFileSync(path.join(dir, '%E0%A4%A.json'), '{}');        // name does not decode
  fs.writeFileSync(path.join(dir, '..%2Fevil.json'), '{}');       // decodes to a path outside the project
  fs.writeFileSync(path.join(dir, 'other%2FDockerfile.json'), '{ not json');
  const removed: string[] = [], log: string[] = [];
  const runner: Runner = async (_cmd, args) => { if (args[1] === 'ls') return ok(['a', 'accepted', 'c', 'latest'].map(t => `cha-candidate:${t}\t1MB`).join('\n')); removed.push(args[2]); return ok(); };
  await autoCleanup(root, 'svc/Dockerfile', [], runner, l => log.push(l));
  assert.deepEqual(removed.sort(), ['cha-candidate:a', 'cha-candidate:c']);
  for (const f of ['%E0%A4%A.json', '..%2Fevil.json', 'other%2FDockerfile.json']) assert.ok(log.some(l => l.includes(f)), `${f}: ${log.join('\n')}`);
});

test('automatic cleanup never throws', async () => {
  const { root, runDir } = project();
  runDir('2026-12-01', 'svc/Dockerfile', 'cha-candidate:a');
  const log: string[] = [];
  await autoCleanup(root, 'svc/Dockerfile', [], async () => { throw new Error('docker gone'); }, l => log.push(l));
  assert.ok(log.some(l => l.includes('docker gone')), log.join('\n'));
});
