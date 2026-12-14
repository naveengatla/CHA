import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { thorough, estimate, ThoroughDeps } from './index';
import { Behaviour } from './behavior';
import { setCacheDir, type Finding } from '../understand/scan';

setCacheDir(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cha-th-key-')), 'scan-cache'));   // the run key stays out of the real home folder

const F = (severity: any, n: number): Finding[] => Array.from({ length: n }, (_, i) => ({ id: `C${i}`, severity, pkg: 'p', version: '1', type: 'deb', fixedIn: [], layer: 'os', paths: [] }));
const B = (b: Partial<Behaviour> = {}): Behaviour => ({ started: true, stayedUp: true, exitCode: null, portsAnswering: [3000], healthStatus: 200, logsTail: '', lockedDown: true, ...b });

function deps(over: Partial<{ broken: string[]; behaviour: Record<string, Behaviour>; risk: Record<string, number>; size: Record<string, number>; user: Record<string, string>; proposed: Record<string, string> }> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-th-'));
  fs.writeFileSync(path.join(root, 'Dockerfile'), 'FROM node:22\nCMD ["node","server.js"]\n');
  const tagOf = (image: string) => image.split('-').pop()!;
  const built: string[] = [], removed: string[] = [];
  const dfs: Record<string, string> = {};
  const d: ThoroughDeps = {
    understand: async () => ({
      root, dockerfilePath: path.join(root, 'Dockerfile'), dockerfileText: 'FROM node:22\n', dockerfile: { args: {}, stages: [] },
      image: { ref: 'cha-original:r', sizeBytes: 1000, ports: [3000], user: 'root', workdir: '/app' }, findings: { os: F('critical', 3), app: F('high', 1) },
      risk: 30, profile: { id: 'node-web', title: 'Node.js web app', stance: 'standard', notes: [] }, signals: { files: [], baseImages: [], text: '' }, packages: [], workDir: path.join(root, '.cha', 'runs', 'r'), warnings: [],
    }) as any,
    candidates: async () => [
      { name: 'minimal', proposed: over.proposed?.minimal ?? 'FROM distroless\n', changes: [], extraFiles: {} },
      { name: 'slim', proposed: over.proposed?.slim ?? 'FROM slim\n', changes: [], extraFiles: {} },
      { name: 'refreshed', proposed: over.proposed?.refreshed ?? 'FROM node:22\nUSER node\n', changes: [], extraFiles: {} },
    ],
    build: async (df, image) => { built.push(image); dfs[tagOf(image)] = df; return over.broken?.includes(tagOf(image)) ? { ok: false, error: 'npm ERR!' } : { ok: true, sizeBytes: over.size?.[tagOf(image)] ?? 200, user: over.user?.[tagOf(image)] }; },
    observe: async (image) => image.startsWith('cha-original') ? B() : (over.behaviour?.[tagOf(image)] ?? B()),
    scan: async (image) => { const r = over.risk?.[tagOf(image)] ?? 5; return F('critical', Math.floor(r / 10)).concat(F('medium', 0)); },
    removeImage: async (image) => { removed.push(image); },
    inspectFiles: async () => ({ setuid: [], worldWritable: [], secrets: [], caches: [], large: [] }),
    simulatePurge: async (_image, names) => ({ safe: names, pullsOthers: [] }),
    lookupImage: async () => ({ exists: true, digest: 'sha256:x', tags: ['22', '22-slim'] }),
    resolve: async () => null,
  };
  return { d, root, built, removed, dfs };
}

test('first candidate that builds, behaves the same and is not riskier wins; the rest are not built', async () => {
  const { d, built } = deps();
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.equal(r.winner?.name, 'minimal');
  assert.equal(built.length, 1);
  assert.equal(r.behaviorVerified, true);
});

test('a candidate that fails to build or breaks behavior is skipped with the reason recorded', async () => {
  const { d } = deps({ broken: ['minimal'], behaviour: { slim: B({ portsAnswering: [] }) } });
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.equal(r.winner?.name, 'refreshed');
  assert.match(r.candidates[0].buildError!, /npm ERR/);
  assert.match(r.candidates[1].comparison!.notes.join(' '), /3000 did not answer within/);
});

test('tryAll builds every candidate and keeps the lowest risk, then the smallest', async () => {
  const { d, built } = deps({ risk: { minimal: 10, slim: 0, refreshed: 0 }, size: { slim: 300, refreshed: 900 } });
  const r = await thorough({ root: '/x', settings: { preferDistroless: true, tryAll: true } }, d);
  assert.equal(built.length, 3);
  assert.equal(r.winner?.name, 'slim');
});

test('a candidate with more critical/high findings than the original is never chosen', async () => {
  const { d } = deps({ risk: { minimal: 90, slim: 90, refreshed: 90 } });
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.equal(r.winner, null);
  assert.match(r.message, /No candidate/);
});

test('when the original does not start, the winner is marked behavior not verified', async () => {
  const { d } = deps();
  d.observe = async () => B({ started: false });
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.equal(r.winner?.name, 'minimal');
  assert.equal(r.behaviorVerified, false);
});

test('the report, the winning Dockerfile and report.json are written to the run folder; losing images removed', async () => {
  const { d, removed } = deps({ broken: ['minimal'] });
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  for (const f of ['report.md', 'report.json', 'Dockerfile.proposed']) assert.ok(fs.existsSync(path.join(r.workDir, f)), f);
  assert.equal(fs.readFileSync(path.join(r.workDir, 'Dockerfile.proposed'), 'utf8'), 'FROM slim\n');
  assert.ok(!removed.some(i => i.endsWith('-slim')), 'winner image kept');
  const json = JSON.parse(fs.readFileSync(path.join(r.workDir, 'report.json'), 'utf8'));
  assert.equal(json.winner.image, r.winner!.image);
  assert.equal(json.winner.recipe, 'whole');
  assert.equal(json.understand.findings, undefined, 'the original\'s findings are kept once, under original');
  assert.ok(json.original.findings.length);
});

test('after the result, the run cleans up its Dockerfile; a failing cleanup never fails the run', async () => {
  const { d, root } = deps();
  let called: unknown[] | undefined;
  d.cleanup = async (...a) => { called = a; throw new Error('docker gone'); };
  const lines: string[] = [];
  const r = await thorough({ root: '/x', settings: { preferDistroless: true }, cleanupKeep: ['cha-candidate:mine'], log: l => lines.push(l) }, d);
  assert.ok(r.winner);
  await new Promise(res => setImmediate(res));
  assert.deepEqual(called?.slice(0, 3), [root, 'Dockerfile', ['cha-candidate:mine']]);
  assert.ok(lines.some(l => l.includes('docker gone')), lines.join('\n'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.workDir, 'report.json'), 'utf8')).cleanupV, 1, 'the run is marked as one this version cleans up');
});

test('with no keep list known (MCP without CHA_CLEANUP_KEEP), the run never cleans up', async () => {
  const { d } = deps();
  let called = false;
  d.cleanup = async () => { called = true; };
  await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  await new Promise(res => setImmediate(res));
  assert.equal(called, false);
});

test('report.json: a rule-built winner records its recipe and the keys of its applied changes', async () => {
  const { d } = deps();
  const changes = [{ rule: 'non-root', title: 'Run as user 10001', reason: '', tested: false as const, applied: true, key: 'non-root' },
    { rule: 'secrets', title: 'Secrets in ENV', reason: '', tested: false as const, applied: false, key: 'secrets:X' }];
  d.candidates = async () => [{ name: 'slim-runtime', proposed: 'FROM slim\n', changes, extraFiles: {} }];
  let r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  let json = JSON.parse(fs.readFileSync(path.join(r.workDir, 'report.json'), 'utf8'));
  assert.equal(json.winner.recipe, 'slim-runtime');
  assert.deepEqual(json.winner.keys, ['non-root']);
  r = await thorough({ root: '/x', settings: { preferDistroless: true }, only: { name: 'quick-harden', proposed: 'FROM slim\n', changes, extraFiles: {} } }, d);
  json = JSON.parse(fs.readFileSync(path.join(r.workDir, 'report.json'), 'utf8'));
  assert.equal(json.winner.recipe, 'check-it');
});

test('the report always says what was not checked, and flags behavior not verified', async () => {
  const { d } = deps();
  d.observe = async () => B({ started: false });
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  const md = fs.readFileSync(path.join(r.workDir, 'report.md'), 'utf8');
  assert.match(md, /## What was not checked/);
  assert.match(md, /Behavior not verified/);
  assert.match(md, /App dependency vulnerabilities \(reported only\)/);
  assert.match(md, /\| minimal \| yes \| not-verified \|/);
});

/** A model that replies in order (the last reply repeats) and answers the purpose question separately. */
const scriptedAi = (replies: string[], seen: string[] = []) => {
  let i = 0;
  return { name: 'fake-ai', ask: async (_s: string, u: string) => (u.includes('<facts>') ? 'A small web API.' : (seen.push(u), replies[Math.min(i++, replies.length - 1)])) };
};
const J = (o: unknown) => JSON.stringify(o);
const DISTROLESS = 'FROM gcr.io/distroless/nodejs22-debian13:nonroot\nCMD ["server.js"]\n';
const proposeAndTest = [J({ tool: 'propose', input: { dockerfile: DISTROLESS, reasons: 'no shell needed' } }), J({ tool: 'test_candidate', input: { name: 'ai-1' } }), J({ done: true })];

test('AI: with no DHI/distroless/chiseled candidate, the agent runs first; its candidate passes the same gate; every step is logged', async () => {
  const { d, built } = deps();
  const lines: string[] = [];
  const r = await thorough({ root: '/x', settings: { preferDistroless: true }, ai: scriptedAi(proposeAndTest), aiLog: l => lines.push(l) }, d);
  assert.equal(r.candidates[0].name, 'ai-1');
  assert.equal(r.winner?.name, 'ai-1');
  assert.equal(built.length, 1, 'the accepted AI candidate stops the run (first pass wins)');
  assert.ok(r.candidates[0].findings && r.candidates[0].comparison, 'built, compared and scanned like any candidate');
  assert.equal(r.purpose, 'A small web API.');
  assert.deepEqual(r.ai?.steps.map(s => s.tool), ['propose', 'test_candidate', 'describe_purpose']);
  assert.equal(lines.length, 4, 'the task, then three steps');
  assert.match(lines[0], /^Task 1: Workload/);
  assert.match(fs.readFileSync(path.join(r.workDir, 'ai.log'), 'utf8'), /Model: fake-ai[\s\S]*AI step 2 \([\d.]+ s\): tests ai-1 → ACCEPTED[\s\S]*test_candidate[\s\S]*ACCEPTED/);
  const md = fs.readFileSync(path.join(r.workDir, 'report.md'), 'utf8');
  assert.match(md, /AI guess[\s\S]*A small web API/);
  assert.match(md, /## AI in this run[\s\S]*Model: fake-ai[\s\S]*Sent to the model: Dockerfile[\s\S]*1\. `propose`[\s\S]*ai\.log/);
});

test('AI: no agent before the queue when a distroless candidate exists; a failure gets the agent as repair, tried right after', async () => {
  const { d } = deps({ broken: ['distroless'] });
  d.candidates = async () => [{ name: 'distroless', proposed: 'FROM gcr.io/distroless/nodejs22-debian13\n', changes: [], extraFiles: {} }, { name: 'slim', proposed: 'FROM slim\n', changes: [], extraFiles: {} }];
  const seen: string[] = [];
  const r = await thorough({ root: '/x', settings: { preferDistroless: true }, ai: scriptedAi(proposeAndTest, seen) }, d);
  assert.deepEqual(r.candidates.filter(c => !/^not tried/.test(c.rejectedBecause ?? '')).map(c => c.name), ['distroless', 'ai-1']);
  assert.equal(r.winner?.name, 'ai-1');
  assert.match(seen[0], /<task>\nCandidate distroless[\s\S]*did not build[\s\S]*npm ERR!/);
  assert.ok(r.ai?.sent.includes('container log lines'));
});

test('AI: trimmed-slim is never repaired by the agent', async () => {
  const { d } = deps({ broken: ['slim'] });   // the fake names images by their last "-" part
  d.candidates = async () => [{ name: 'trimmed-slim', proposed: 'FROM slim\n', changes: [], extraFiles: {} }];
  const seen: string[] = [];
  const r = await thorough({ root: '/x', settings: { preferDistroless: true }, ai: scriptedAi(proposeAndTest, seen) }, d);
  assert.deepEqual(r.candidates.map(c => c.name), ['trimmed-slim']);
  assert.equal(seen.length, 0);
});

test('AI: a proposal the agent did not test is tested next; untrusted ones never become candidates', async () => {
  const { d } = deps();
  const r = await thorough({ root: '/x', settings: { preferDistroless: true }, ai: scriptedAi([
    J({ tool: 'propose', input: { dockerfile: 'FROM evil.io/node\n' } }), J({ tool: 'propose', input: { dockerfile: DISTROLESS } }), J({ done: true })]) }, d);
  assert.deepEqual(r.candidates.filter(c => !/^not tried/.test(c.rejectedBecause ?? '')).map(c => c.name), ['ai-1']);
  assert.equal(r.winner?.name, 'ai-1');
  assert.match(r.ai!.steps[0].output, /^Refused/);
});

test('fix2/3: ai.log and the report hold each task sent; env file values are masked in everything sent to the model', async () => {
  const { d, root } = deps({ broken: [] , behaviour: { distroless: B({ portsAnswering: [], logsTail: 'connecting with token=hunter2-very-secret' }) } });
  d.candidates = async () => [{ name: 'distroless', proposed: 'FROM gcr.io/distroless/nodejs22-debian13\n', changes: [], extraFiles: {} }];
  const envFile = path.join(root, '.env.example');
  fs.writeFileSync(envFile, '# comment\nAPI_TOKEN=hunter2-very-secret\nDEBUG=1\nexport DB_PASS="s3cr3t-pass"\n');
  const seen: string[] = [];
  const lines: string[] = [];
  const r = await thorough({ root: '/x', envFile, settings: { preferDistroless: true }, ai: scriptedAi([J({ tool: 'read_project', input: {} }), J({ done: true })], seen), aiLog: l => lines.push(l) }, d);
  const all = seen.join('\n');
  assert.match(all, /token=\*\*\*/);
  assert.doesNotMatch(all, /hunter2|s3cr3t/);
  const log = fs.readFileSync(path.join(r.workDir, 'ai.log'), 'utf8');
  assert.match(log, /Task 1: Candidate distroless[\s\S]*token=\*\*\*[\s\S]*Starting Dockerfile:\n {2}FROM gcr\.io\/distroless\/nodejs22-debian13[\s\S]*AI step 1 /);
  assert.doesNotMatch(log, /hunter2/);
  assert.match(lines[0], /^Task 1: Candidate distroless/);
  const md = fs.readFileSync(path.join(r.workDir, 'report.md'), 'utf8');
  assert.match(md, /## AI in this run[\s\S]*Your source files are not sent as files\. Build errors and container log lines can show parts of them, or of any file the app prints\.[\s\S]*Task 1: Candidate distroless/);
  assert.doesNotMatch(md, /hunter2/);
});

test('the agent may look up only trusted registries', async () => {
  const { d } = deps();
  const looked: string[] = [];
  d.lookupImage = async ref => { looked.push(ref); return { exists: true }; };
  const r = await thorough({ root: '/x', settings: { preferDistroless: true }, ai: scriptedAi([J({ tool: 'lookup_image', input: { ref: 'evil.example/x:1' } }), J({ tool: 'lookup_image', input: { ref: 'node:22-slim' } }), J({ done: true })]) }, d);
  assert.deepEqual(looked, ['node:22-slim']);
  assert.match(r.ai!.steps[0].output, /not a trusted registry/);
});

test('fix2-4: a cancel during the first AI request still leaves ai.log with the task that was sent', async () => {
  const { d, root } = deps();
  const ac = new AbortController();
  const ai = { name: 'fake-ai', ask: async () => { ac.abort(); throw new Error('aborted'); } };
  await assert.rejects(thorough({ root: '/x', settings: { preferDistroless: true }, ai, signal: ac.signal }, d), /Cancelled/);
  const log = fs.readFileSync(path.join(root, '.cha', 'runs', 'r', 'ai.log'), 'utf8');
  assert.match(log, /Task 1: Workload[\s\S]*Starting Dockerfile:\n {2}FROM node:22/);
  assert.doesNotMatch(log, /AI step/);
});

test('AI: cancel during the agent loop stops it, removes the images and keeps the steps done in ai.log', async () => {
  const { d, removed, root } = deps();
  const ac = new AbortController();
  let calls = 0;
  const ai = { name: 'fake-ai', ask: async () => { if (++calls === 3) ac.abort(); return calls === 1 ? J({ tool: 'read_project', input: {} }) : J({ tool: 'lookup_image', input: { ref: 'node:22' } }); } };
  await assert.rejects(thorough({ root: '/x', settings: { preferDistroless: true }, ai, signal: ac.signal }, d), /Cancelled/);
  const log = fs.readFileSync(path.join(root, '.cha', 'runs', 'r', 'ai.log'), 'utf8');
  assert.match(log, /AI step 1 [\s\S]*read_project[\s\S]*AI step 2 [\s\S]*lookup_image/);
  assert.doesNotMatch(log, /AI step 3/);
  assert.ok(removed.includes('cha-original:r'));
});
import { defaultCandidates } from './index';
import { loadProfiles } from '../knowledge/profiles';
import { parseDockerfile } from '../understand/dockerfile';

function nodeUnderstanding() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-dhi-'));
  const text = 'FROM node:22\nWORKDIR /app\nCOPY . .\nCMD ["node", "server.js"]\n';
  fs.writeFileSync(path.join(root, 'Dockerfile'), text);
  return { dockerfilePath: path.join(root, 'Dockerfile'), dockerfileText: text, dockerfile: parseDockerfile(text),
    profile: loadProfiles().find(p => p.id === 'node-web'), image: { user: 'root' } } as any;
}

test('with DHI enabled and reachable, a hardened-dhi candidate on dhi.io comes first', async () => {
  const notes: string[] = [];
  const c = await defaultCandidates(nodeUnderstanding(), { preferDistroless: true, dhi: true }, notes, async ref => (ref.startsWith('dhi.io/') ? 'sha256:' + 'e'.repeat(64) : null));
  assert.equal(c[0].name, 'hardened-dhi');
  assert.match(c[0].proposed, /FROM dhi\.io\/node:22@sha256:e{64}/);
  assert.deepEqual(notes, []);
});

test('with DHI enabled but not reachable, no DHI candidate and a note says to log in', async () => {
  const notes: string[] = [];
  const c = await defaultCandidates(nodeUnderstanding(), { preferDistroless: true, dhi: true }, notes, async () => null);
  assert.ok(!c.some(x => x.name === 'hardened-dhi'));
  assert.match(notes.join(' '), /docker login dhi\.io/);
});

test('a health path that is not a URL path is refused up front, not silently skipped', async () => {
  const { d } = deps();
  await assert.rejects(thorough({ root: '/x', healthPath: 'C:/Program Files/Git/healthz', settings: { preferDistroless: true } }, d), /Health check path must start with \//);
});

test('images (original included) are removed even when a later step throws', async () => {
  const { d, removed } = deps({ broken: ['minimal'] });
  d.scan = async () => { throw new Error('scanner crashed'); };
  await assert.rejects(thorough({ root: '/x', settings: { preferDistroless: true } }, d), /scanner crashed/);
  assert.ok(removed.some(i => i.startsWith('cha-original:')), 'original removed');
  assert.ok(removed.some(i => i.endsWith('-slim')), 'built candidate removed');
});

test('on success the original image is removed and the winner is kept', async () => {
  const { d, removed } = deps();
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.ok(removed.some(i => i.startsWith('cha-original:')));
  assert.ok(!removed.includes(r.winner!.image));
});

const report = (r: { workDir: string }) => fs.readFileSync(path.join(r.workDir, 'report.md'), 'utf8');

test('going from root to non-root counts as safer even at the same size and risk', async () => {
  const same = { risk: { minimal: 30, slim: 30, refreshed: 30 }, size: { minimal: 1000, slim: 1000, refreshed: 1000 } };
  const { d } = deps({ ...same, user: { minimal: 'app' } });
  assert.equal((await thorough({ root: '/x', settings: { preferDistroless: true } }, d)).winner?.name, 'minimal');
  const { d: d2 } = deps({ ...same, user: { minimal: 'root', slim: 'root', refreshed: 'root' } });
  assert.equal((await thorough({ root: '/x', settings: { preferDistroless: true } }, d2)).winner, null);
});

test('a winner bigger than the original is called out, with the candidates that failed', async () => {
  const { d } = deps({ broken: ['minimal', 'slim'], size: { refreshed: 1600 } });
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.equal(r.winner?.name, 'refreshed');
  const n = r.notes.join(' ');
  assert.match(n, /bigger than the original/);
  assert.match(n, /minimal \(did not build\)/);
  assert.match(n, /slim \(did not build\)/);
});

test('"Runs as" in the report is the user of the built image, not the USER text', async () => {
  const { d } = deps({ broken: ['minimal', 'slim'], user: { refreshed: 'jovyan' }, proposed: { refreshed: 'FROM kf\nUSER ${NB_USER}\n' } });
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.match(report(r), /\| Runs as \| root \| jovyan \|/);
});

test('the recommended Dockerfile no longer says it was not built or tested', async () => {
  const { HEADER } = require('../fast');
  const { d } = deps({ proposed: { minimal: `${HEADER}\nFROM distroless\n` } });
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  const df = fs.readFileSync(path.join(r.workDir, 'Dockerfile.proposed'), 'utf8');
  assert.doesNotMatch(df + report(r), /NOT built or tested/);
  assert.match(df, /^# Recommended by CHA/);
});

test('the short summary carries the before/after numbers', async () => {
  const { summarizeThorough } = require('../report/text');
  const { d } = deps({ user: { minimal: 'nonroot' } });
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  const t = summarizeThorough(r);
  assert.match(t, /Size: 1000 B → 200 B|Size: 0 MB → 0 MB/);
  assert.match(t, /Critical\/high: 3\/1 → 0\/0|Critical\/high: 3\/0 → 0\/0/);
  assert.match(t, /Runs as: root → nonroot/);
});

test('app dependency findings are actually listed in the report', async () => {
  const { d } = deps();
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.match(report(r), /C0 \(high\) in p 1/);
});

test('candidates are named after what changed: distroless, slim-runtime, same-base-patched', async () => {
  const c = await defaultCandidates(nodeUnderstanding(), { preferDistroless: true }, [], async () => 'sha256:' + 'e'.repeat(64));
  assert.deepEqual(c.map(x => x.name), ['distroless', 'slim-runtime', 'same-base-patched']);
});

test('a .NET runtime moved to chiseled is named "chiseled", not distroless', async () => {
  const text = 'FROM mcr.microsoft.com/dotnet/sdk:8.0 AS build\nWORKDIR /src\nCOPY . .\nRUN dotnet publish -o /app\nFROM mcr.microsoft.com/dotnet/aspnet:8.0\nCOPY --from=build /app /app\nENTRYPOINT ["dotnet", "/app/Api.dll"]\n';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-net-'));
  const u = { dockerfilePath: path.join(root, 'Dockerfile'), dockerfileText: text, dockerfile: parseDockerfile(text), profile: loadProfiles().find(p => p.id === 'dotnet-web'), image: { user: 'root' } } as any;
  const c = await defaultCandidates(u, { preferDistroless: true }, [], async () => 'sha256:' + 'e'.repeat(64));
  assert.deepEqual(c.map(x => x.name), ['chiseled', 'same-base-patched']);
  assert.match(c[0].proposed, /noble-chiseled/);
});

test('the report says the winner image is kept and how to remove it', async () => {
  const { d } = deps();
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.match(report(r), new RegExp(`docker image rm ${r.winner!.image}`));
});

test('progress: each candidate reports building, running and scanning, numbered', async () => {
  const { d } = deps({});
  const seen: string[] = [];
  await thorough({ root: '/x', settings: { preferDistroless: true }, progress: m => seen.push(m) }, d);
  assert.match(seen[0], /Running the original/);
  assert.ok(seen.includes('Candidate 1 of 3 (minimal): building'));
  assert.ok(seen.some(m => /Candidate 1 of 3 \(minimal\): scanning/.test(m)));
});

test('review: when the original never answers on its port, candidates are not each watched for 2 minutes', async () => {
  const { d } = deps();
  const waits: number[] = [];
  d.observe = async (image, ctx) => { waits.push(ctx.waitSeconds!); return B({ portsAnswering: [] }); };
  await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.deepEqual(waits, [120, 20]);
});

test('progress counts steps up to a total, says when the other candidates are skipped, and ends with the report step', async () => {
  const { d } = deps({ broken: ['minimal'] });
  const seen: { m: string; step: number; total?: number }[] = [];
  await thorough({ root: '/x', settings: { preferDistroless: true }, progress: (m, at) => seen.push({ m, ...at! }) }, d);
  assert.ok(seen.every((s, i) => i === 0 || s.step > seen[i - 1].step), 'steps only go up');
  assert.ok(seen.every(s => s.total !== undefined && s.step <= s.total), 'every message has a total (an estimate until the candidates are known)');
  assert.ok(seen.some(s => /other 1 is skipped/.test(s.m)));
  const last = seen.at(-1)!;
  assert.match(last.m, /Removing the images CHA built/);
  assert.ok(seen.some(s => /writing the report/.test(s.m)));
  assert.equal(last.step, last.total);
});

test('estimate by workload', () => {
  assert.equal(estimate('ml-gpu'), 'about 10 to 25 minutes');
  for (const id of ['node-web', 'python-web', 'go-static', 'java']) assert.equal(estimate(id), 'about 2 to 9 minutes (up to 11 when a base image is pulled)');
  assert.equal(estimate(undefined), 'about 2 to 12 minutes');
});

test('total never goes up after candidates are known', async () => {
  const { d } = deps({ broken: ['minimal'], behaviour: { slim: B({ portsAnswering: [] }) } });
  const seen: { m: string; step: number; total: number }[] = [];
  await thorough({ root: '/x', settings: { preferDistroless: true }, progress: (m, at) => seen.push({ m, step: at!.step, total: at!.total! }) }, d);
  const from = seen.findIndex(s => /Candidate 1 of 3 \(minimal\): building/.test(s.m));
  assert.ok(from > 0);
  for (let i = from + 1; i < seen.length; i++) assert.ok(seen[i].total <= seen[i - 1].total, `total grew at "${seen[i].m}"`);
  assert.ok(seen.every(s => s.step <= s.total));
});

test('heartbeat during a long step', { timeout: 10_000 }, async t => {
  // CHA's heartbeat timer does not keep Node running, and nothing else here does.
  const alive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(alive));
  const { d } = deps();
  const slow = d.scan;
  let beats = 0, release!: () => void;
  const twoBeats = new Promise<void>(r => { release = r; });
  // The scan ends only after two heartbeats: no race with the clock, however loaded the machine is.
  d.scan = async (...a) => { await twoBeats; return slow(...a); };
  const seen: string[] = [];
  await thorough({ root: '/x', settings: { preferDistroless: true }, heartbeatMs: 10,
    progress: m => { seen.push(m); if (/still (scanning|building).*\(\d+:\d\d\)/.test(m) && ++beats === 2) release(); } }, d);
  assert.ok(beats >= 2, seen.join('\n'));
  const n = seen.length;
  await new Promise(r => setTimeout(r, 50));   // a slow machine can only make this pass, never fail
  assert.equal(seen.length, n, 'no heartbeat after the run ends');
});

test('heartbeat also covers the capitalised messages of the understand step', { timeout: 10_000 }, async t => {
  // CHA's heartbeat timer does not keep Node running, and nothing else here does.
  const alive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(alive));
  const { d } = deps();
  const inner = d.understand;
  const seen: string[] = [];
  const until = async (ok: () => boolean) => { while (!ok()) await new Promise(r => setTimeout(r, 5)); };
  // Each message's step ends only after its heartbeat has arrived.
  d.understand = async o => {
    for (const [m, w] of [['Building your image', 'building'], ['Scanning the image', 'scanning']]) {
      o.progress?.(m);
      await until(() => seen.some(s => new RegExp(`still ${w} \\(\\d+:\\d\\d\\)`).test(s)));
    }
    return inner(o);
  };
  await thorough({ root: '/x', settings: { preferDistroless: true }, heartbeatMs: 10, progress: m => seen.push(m) }, d);
  assert.ok(seen.some(m => /still building \(\d+:\d\d\)/.test(m)), seen.join('\n'));
  assert.ok(seen.some(m => /still scanning \(\d+:\d\d\)/.test(m)), seen.join('\n'));
});

test('cancel: Verify stops at the next step and still removes every image it built', async () => {
  const { d, removed, built } = deps();
  const ac = new AbortController();
  d.observe = async (image) => { if (!image.startsWith('cha-original')) ac.abort(); return B(); };
  await assert.rejects(thorough({ root: '/x', settings: { preferDistroless: true }, signal: ac.signal }, d), /Cancelled/);
  assert.equal(built.length, 1);
  assert.ok(removed.includes(built[0]) && removed.includes('cha-original:r'));
});

const NODE_SLIM = 'FROM node:22-slim\nWORKDIR /app\nCOPY --from=build --chown=node:node /app /app\nUSER node\nCMD ["node","server.js"]\n';
const named = (...names: [string, string][]) => async () => names.map(([name, proposed]) => ({ name, proposed, changes: [], extraFiles: {} }));

test('owner needs a shell: DHI and distroless candidates are not tried, with the reason', async () => {
  const { d, built } = deps();
  d.candidates = named(['hardened-dhi', 'FROM dhi.io/node:22\n'], ['distroless', 'FROM gcr.io/distroless/nodejs22\n'], ['slim-runtime', NODE_SLIM]);
  const r = await thorough({ root: '/x', settings: { preferDistroless: true }, context: { needsShell: true } }, d);
  assert.equal(r.winner?.name, 'slim-runtime');
  assert.deepEqual(built.map(i => i.split('-').pop()), ['runtime']);
  for (const n of ['hardened-dhi', 'distroless']) {
    const c = r.candidates.find(x => x.name === n)!;
    assert.equal(c.built, false);
    assert.equal(c.rejectedBecause, 'owner: needs a shell');
  }
  assert.match(report(r), /\| distroless \| no \|.*owner: needs a shell/);
});

test('owner must run as root: candidates keep the original user', async () => {
  const { d, dfs } = deps();
  d.candidates = named(['slim-runtime', NODE_SLIM]);
  await thorough({ root: '/x', settings: { preferDistroless: true }, context: { mustRunAsRoot: true } }, d);
  assert.doesNotMatch(dfs.runtime, /USER node/);
  assert.match(dfs.runtime, /^USER 0$/m);
});

test('the owner check is passed to every run', async () => {
  const { d } = deps();
  const seen: unknown[] = [];
  const check = { method: 'GET' as const, path: '/ok', expectStatus: 200 };
  d.observe = async (_i, ctx) => { seen.push(ctx.check); return B(); };
  await thorough({ root: '/x', settings: { preferDistroless: true }, context: { check } }, d);
  assert.ok(seen.length >= 2 && seen.every(c => c === check));
});

test('rule A: app files root-owned; only folders the original wrote to stay writable (shell runtimes only)', async () => {
  const { d, dfs } = deps({ broken: ['distroless'] });
  d.candidates = named(['distroless', 'FROM gcr.io/distroless/nodejs22:nonroot\nCOPY --from=build --chown=65532:65532 /app /app\nCMD ["server.js"]\n'], ['slim-runtime', NODE_SLIM]);
  d.observe = async (image) => image.startsWith('cha-original') ? B({ written: ['/app', '/app/logs', '/app/logs/x.log', '/tmp', '/tmp/a'] }) : B();
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.match(dfs.runtime, /COPY --from=build --chown=root:root \/app \/app\nRUN mkdir -p '\/app\/logs' && chown -R node '\/app\/logs'\nUSER node/);
  assert.doesNotMatch(dfs.distroless, /root:root/);
  assert.match(r.notes.join(' '), /distroless.*no shell/);
  assert.ok(r.winner!.changes.some(c => c.rule === 'root-owned-app' && c.applied));
});

test('rule A: the chown step comes after the last COPY, switching to root and back when a USER came first', () => {
  const { rootOwnedApp } = require('./index');
  const df = 'FROM node:22-slim\nWORKDIR /app\nUSER node\nCOPY --chown=node:node . .\nCMD ["node","server.js"]\n';
  const a = rootOwnedApp(df, ['/app/logs']);
  assert.equal(a.proposed, "FROM node:22-slim\nWORKDIR /app\nUSER node\nCOPY --chown=root:root . .\nUSER root\nRUN mkdir -p '/app/logs' && chown -R node '/app/logs'\nUSER node\nCMD [\"node\",\"server.js\"]\n");
  // No USER before the COPY: the step runs as the base's user (root), no switching.
  const b = rootOwnedApp('FROM node:22-slim\nCOPY --chown=node:node . /app\nRUN npm ci\nUSER node\nCMD ["node","s.js"]\n', ['/app/logs']);
  assert.match(b.proposed, /COPY --chown=root:root \. \/app\nRUN mkdir -p '\/app\/logs' && chown -R node '\/app\/logs'\nRUN npm ci\nUSER node\n/);
});

test('rule A: the shell check uses the ARG-resolved base of the last stage', () => {
  const { rootOwnedApp } = require('./index');
  const df = 'ARG BASE=gcr.io/distroless/nodejs22-debian13\nFROM ${BASE}\nCOPY --chown=65532:65532 . /app\nUSER 65532\nCMD ["s.js"]\n';
  assert.equal(rootOwnedApp(df, ['/app/logs']), 'no-shell');
});

test('rule A is skipped when the original writes straight into its app folder', async () => {
  const { d, dfs } = deps();
  d.candidates = named(['slim-runtime', NODE_SLIM]);
  d.observe = async (image) => image.startsWith('cha-original') ? B({ written: ['/app', '/app/out.txt'] }) : B();
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.match(dfs.runtime, /--chown=node:node/);
  assert.match(r.notes.join(' '), /writes into \/app itself/);
});

test('evidence: SBOMs copied, image checks of original and winner, fix list at the top of the report', async () => {
  const { d } = deps();
  const understand = d.understand;
  d.understand = async (o) => {
    const u = await understand(o);
    u.findings.app = [
      { id: 'GHSA-1', severity: 'high', pkg: 'express', version: '4.17.0', type: 'npm', fixedIn: ['4.19.2'], layer: 'app', paths: [] },
      { id: 'GHSA-2', severity: 'medium', pkg: 'express', version: '4.17.0', type: 'npm', fixedIn: ['4.20.0'], layer: 'app', paths: [] },
      { id: 'GHSA-3', severity: 'low', pkg: 'left-pad', version: '1.0.0', type: 'npm', fixedIn: [], layer: 'app', paths: [] },
      { id: 'GHSA-4', severity: 'high', pkg: 'plexus-utils', version: '4.0.1', type: 'java-archive', fixedIn: ['4.0.3'], layer: 'app', paths: [] },
    ];
    fs.mkdirSync(u.workDir, { recursive: true });
    fs.writeFileSync(path.join(u.workDir, 'sbom.json'), '{"original":1}');
    return u;
  };
  const scan = d.scan;
  d.scan = async (image, u, name) => { fs.mkdirSync(path.join(u.workDir, `scan-${name}`), { recursive: true }); fs.writeFileSync(path.join(u.workDir, `scan-${name}`, 'sbom.json'), '{"winner":1}');
    // The winner still ships express; plexus-utils (a build tool's jar) is not in it.
    return [...await scan(image, u, name), { id: 'GHSA-1', severity: 'high', pkg: 'express', version: '4.17.0', type: 'npm', fixedIn: ['4.19.2'], layer: 'app', paths: [] }]; };
  d.inspectFiles = async (image) => image.startsWith('cha-original')
    ? { setuid: ['/usr/bin/su'], worldWritable: [], secrets: ['/app/.env'], caches: ['/var/lib/apt/lists'], large: [] }
    : { setuid: [], worldWritable: [], secrets: [], caches: [], large: [] };
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.equal(fs.readFileSync(path.join(r.workDir, 'sbom-original.json'), 'utf8'), '{"original":1}');
  assert.equal(fs.readFileSync(path.join(r.workDir, 'sbom-winner.json'), 'utf8'), '{"winner":1}');
  const md = report(r);
  assert.match(md, /## Fix list for app dependencies[\s\S]*upgrade express from 4\.17\.0 to 4\.20\.0 \(fixes GHSA-1, GHSA-2\)/);
  assert.doesNotMatch(md.split('## Fix list')[1].split('##')[0], /left-pad/);
  assert.doesNotMatch(md.split('## Fix list')[1].split('##')[0], /upgrade plexus-utils/);
  assert.match(md, /Not listed: plexus-utils .*only in the build stage/);
  assert.ok(md.indexOf('## Fix list') < md.indexOf('## Candidates tried'), 'fix list near the top');
  assert.match(md, /## What is inside/);
  assert.match(md, /## Image checks[\s\S]*Setuid\/setgid programs \| 1 \| 0[\s\S]*\/usr\/bin\/su/);
  assert.match(md, /\/app\/\.env/);
  assert.deepEqual(r.imageChecks?.original?.setuid, ['/usr/bin/su']);
});

test('image checks that fail do not fail the run; the reason is noted', async () => {
  const { d } = deps();
  d.inspectFiles = async () => { throw new Error('export failed'); };
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.equal(r.winner?.name, 'minimal');
  assert.match(r.notes.join(' '), /Image checks.*export failed/);
});

function mlUnderstanding(torch: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-ml-'));
  const text = 'FROM pytorch/pytorch:2.11.0-cuda12.8-cudnn9-runtime\nWORKDIR /app\nCOPY . .\nCMD ["python", "serve.py"]\n';
  fs.writeFileSync(path.join(root, 'Dockerfile'), text);
  return { dockerfilePath: path.join(root, 'Dockerfile'), dockerfileText: text, dockerfile: parseDockerfile(text),
    profile: loadProfiles().find(p => p.id === 'ml-gpu'), image: { user: 'root' }, packages: [{ name: 'torch', version: torch, type: 'python' }] } as any;
}
const DHI_ML = 'dhi.io/pytorch:2.11-cuda12.8-cudnn9-debian13';

test('ML: a DHI PyTorch candidate comes first only when torch and CUDA match a tag that resolves', async () => {
  const resolve = async (ref: string) => (!ref.startsWith('dhi.io/') || ref === DHI_ML ? 'sha256:' + 'e'.repeat(64) : null);
  const c = await defaultCandidates(mlUnderstanding('2.11.0+cu128'), { preferDistroless: true, dhi: true }, [], resolve);
  assert.equal(c[0].name, 'hardened-dhi');
  assert.match(c[0].proposed, /^FROM dhi\.io\/pytorch:2\.11-cuda12\.8-cudnn9-debian13@sha256:e{64}$/m);
  const notes: string[] = [];
  const c2 = await defaultCandidates(mlUnderstanding('2.10.1'), { preferDistroless: true, dhi: true }, notes, resolve);
  assert.ok(!c2.some(x => x.name === 'hardened-dhi'));
  assert.match(notes.join(' '), /torch 2\.10.*CUDA 12\.8/);
});

test('.NET DHI: aspnetcore on dhi.io, without USER $APP_UID', async () => {
  const text = 'FROM mcr.microsoft.com/dotnet/sdk:8.0 AS build\nWORKDIR /src\nCOPY . .\nRUN dotnet publish -o /app\nFROM mcr.microsoft.com/dotnet/aspnet:8.0\nCOPY --from=build /app /app\nENTRYPOINT ["dotnet", "/app/Api.dll"]\n';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-net-'));
  const u = { dockerfilePath: path.join(root, 'Dockerfile'), dockerfileText: text, dockerfile: parseDockerfile(text), profile: loadProfiles().find(p => p.id === 'dotnet-web'), image: { user: 'root' } } as any;
  const c = await defaultCandidates(u, { preferDistroless: true, dhi: true }, [], async () => 'sha256:' + 'e'.repeat(64));
  assert.equal(c[0].name, 'hardened-dhi');
  assert.match(c[0].proposed, /^FROM dhi\.io\/aspnetcore:8@sha256:e{64}$/m);
  assert.doesNotMatch(c[0].proposed, /APP_UID|^USER /m);
});

/** Slim runtime on Debian with curl (listed, unused), git (listed, loaded) and libc6 (loaded). */
function trimSetup(distro = 'debian', slimBehaviour?: Behaviour, trimmedBehaviour?: Behaviour) {
  const t = deps();
  const understand = t.d.understand;
  t.d.understand = async (o) => {
    const u = await understand(o);
    u.profile = { ...u.profile!, removablePackages: [{ name: 'curl', reason: 'fetch tool' }, { name: 'git', reason: 'vcs' }] } as any;
    return u;
  };
  t.d.candidates = named(['slim-runtime', NODE_SLIM], ['same-base-patched', 'FROM node:22\nUSER node\n']);
  const scan = t.d.scan;
  t.d.scan = async (image, u, name) => {
    const sbom = { distro: { id: distro, versionID: '12' }, artifacts: ['curl', 'git', 'libc6', 'tzdata', 'procps', 'vim-tiny'].map(n => ({ name: n, version: '1', type: 'deb', metadata: { files: [{ path: `/usr/bin/${n}` }] } })) };
    fs.mkdirSync(path.join(u.workDir, `scan-${name}`), { recursive: true });
    fs.writeFileSync(path.join(u.workDir, `scan-${name}`, 'sbom.json'), JSON.stringify(sbom));
    return scan(image, u, name);
  };
  const ctxs: Record<string, unknown> = {};
  t.d.observe = async (image, ctx) => {
    if (image.startsWith('cha-original')) return B();
    ctxs[image.split(':').pop()!] = ctx.collectUsage;
    if (image.endsWith('trimmed-slim')) return trimmedBehaviour ?? B();
    return slimBehaviour ?? B({ loaded: ['/usr/bin/git', '/bin/libc6'] });
  };
  return { ...t, ctxs };
}

test('trimmed-slim: built from the passing slim runtime, purging only listed packages not seen in use, and preferred', async () => {
  const { d, dfs, built, ctxs } = trimSetup();
  const seen: { step: number; total?: number }[] = [];
  const r = await thorough({ root: '/x', runId: 'r', settings: { preferDistroless: true }, progress: (_m, s) => seen.push(s!) }, d);
  assert.equal(r.winner?.name, 'trimmed-slim');
  assert.equal(ctxs['r-slim-runtime'], true, 'usage collected on the slim runtime run');
  assert.match(dfs.slim, /^RUN apt-get purge -y curl && rm -rf \/var\/lib\/apt\/lists\/\*\nUSER node$/m);
  assert.deepEqual(built.map(i => i.split(':').pop()), ['r-slim-runtime', 'r-trimmed-slim'], 'same-base-patched not built');
  assert.ok(r.winner!.changes.some(c => c.rule === 'trim-packages'));
  const md = report(r);
  assert.match(md, /only what ran during the check was seen/);
  assert.match(md, /git.*in use/);
  assert.match(md, /could remove.*vim-tiny/i);
  const last = seen[seen.length - 1];
  assert.equal(last.step, last.total);
  assert.ok(seen.every((s, i) => i === 0 || s.step > seen[i - 1].step));
});

test('trimmed-slim that fails behavior: slim-runtime still wins, nothing after it is built', async () => {
  const { d, built } = trimSetup('debian', undefined, B({ stayedUp: false, exitCode: 127 }));
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.equal(r.winner?.name, 'slim-runtime');
  assert.equal(r.candidates.find(c => c.name === 'trimmed-slim')?.rejectedBecause, 'behaves differently');
  assert.ok(!built.some(i => i.endsWith('same-base-patched')));
});

test('trimming on Alpine is skipped with the reason, never attempted', async () => {
  const { d, built } = trimSetup('alpine');
  let simulated = false;
  d.simulatePurge = async () => { simulated = true; return { safe: [], pullsOthers: [] }; };
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.equal(r.winner?.name, 'slim-runtime');
  assert.ok(!built.some(i => i.endsWith('trimmed-slim')));
  assert.equal(simulated, false);
  assert.match(r.notes.join(' '), /trimmed-slim.*alpine.*Debian\/Ubuntu/);
});

test('trimming: a package whose purge would pull others out is kept and reported; none left means no trimmed-slim', async () => {
  const { d, built } = trimSetup();
  d.simulatePurge = async (_i, names) => ({ safe: [], pullsOthers: names.map(name => ({ name, also: ['libcurl4'] })) });
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.equal(r.winner?.name, 'slim-runtime');
  assert.ok(!built.some(i => i.endsWith('trimmed-slim')));
  assert.match(r.notes.join(' '), /curl.*libcurl4/);
});

test('trimming: when the app could not be watched (usage unknown), nothing is removed', async () => {
  const { d, built } = trimSetup('debian', B());
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.equal(r.winner?.name, 'slim-runtime');
  assert.ok(!built.some(i => i.endsWith('trimmed-slim')));
  assert.match(r.notes.join(' '), /trimmed-slim.*could not see/);
});

test('trimming: a multi-line HEALTHCHECK whose CMD names git keeps git', async () => {
  const { d, dfs } = trimSetup('debian', B({ loaded: ['/bin/libc6'] }));
  const slimHc = NODE_SLIM.replace('CMD ["node"', 'HEALTHCHECK --interval=30s \\\n  CMD git --version || exit 1\nCMD ["node"');
  d.candidates = named(['slim-runtime', slimHc], ['same-base-patched', 'FROM node:22\nUSER node\n']);
  const r = await thorough({ root: '/x', runId: 'r', settings: { preferDistroless: true } }, d);
  assert.equal(r.winner?.name, 'trimmed-slim');
  assert.match(dfs.slim, /^RUN apt-get purge -y curl && /m);
  assert.match(r.notes.join(' '), /git \(the HEALTHCHECK uses it\)/);
});

/** A go-static project whose distroless candidate builds on golang:1.22 (fake image names end in "-distroless" and "-go"). */
function goSetup(over: Parameters<typeof deps>[0] = {}, buildBase = 'golang:1.22@sha256:' + 'a'.repeat(64)) {
  const t = deps(over);
  const understand = t.d.understand;
  t.d.understand = async (o) => { const u = await understand(o); u.profile = { ...u.profile!, id: 'go-static', title: 'Go static binary' } as any; return u; };
  t.d.candidates = async () => [{ name: 'distroless', proposed: `FROM ${buildBase} AS build\nRUN go build -o /app .\nFROM gcr.io/distroless/static-debian13:nonroot\nCOPY --from=build /app /app\nCMD ["/app"]\n`, extraFiles: {},
    changes: [{ rule: 'go-toolchain', title: 'Build with the newest Go (golang:1-trixie)', reason: 'suggestion from Quick', tested: false, applied: false }] }];
  const resolved: string[] = [];
  t.d.resolve = async ref => { resolved.push(ref); return 'sha256:' + 'b'.repeat(64); };
  return { ...t, resolved };
}

test('newest-go with fewer critical/high than the best candidate wins; built on golang:1-trixie, pinned', async () => {
  const seen: { step: number; total?: number }[] = [];
  const { d, dfs, resolved, removed } = goSetup({ risk: { distroless: 30, go: 0 } });
  const r = await thorough({ root: '/x', runId: 'r', settings: { preferDistroless: true }, progress: (_m, s) => seen.push(s!) }, d);
  assert.equal(r.winner?.name, 'newest-go');
  assert.deepEqual(resolved, ['golang:1-trixie']);
  assert.match(dfs.go, new RegExp(`^FROM golang:1-trixie@sha256:${'b'.repeat(64)} AS build$`, 'm'));
  assert.match(dfs.go, /^FROM gcr\.io\/distroless\/static-debian13:nonroot$/m);
  const goChanges = r.winner!.changes.filter(c => c.rule === 'go-toolchain');
  assert.equal(goChanges.length, 1, 'Quick\'s suggestion is replaced, not listed twice');
  assert.equal(goChanges[0].applied, true);
  assert.ok(removed.some(i => i.endsWith('-distroless')) && !removed.some(i => i.endsWith('newest-go')));
  assert.match(report(r), /newest-go[\s\S]*recommended/i);
  // Built on a distroless winner: fast() cannot rebuild it, so it is taken or left as a whole.
  const json = JSON.parse(fs.readFileSync(path.join(r.workDir, 'report.json'), 'utf8'));
  assert.equal(json.winner.recipe, 'whole');
  assert.deepEqual(json.winner.keys, ['go-toolchain']);
  const last = seen[seen.length - 1];
  assert.equal(last.step, last.total);
  assert.ok(seen.every((s, i) => i === 0 || s.step > seen[i - 1].step));
});

test('newest-go with the same critical/high: the previous winner stays, newest-go is listed as acceptable and removed', async () => {
  const { d, removed } = goSetup({ risk: { distroless: 10, go: 10 } });
  const r = await thorough({ root: '/x', runId: 'r', settings: { preferDistroless: true } }, d);
  assert.equal(r.winner?.name, 'distroless');
  const go = r.candidates.find(c => c.name === 'newest-go');
  assert.equal(go?.accepted, true);
  assert.ok(removed.some(i => i.endsWith('newest-go')));
  assert.match(r.notes.join(' '), /newest-go.*no fewer critical\/high/);
});

test('no newest-go when the build base is already golang:1-trixie, or when nothing passed', async () => {
  const a = goSetup({}, 'golang:1-trixie');
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, a.d);
  assert.equal(r.winner?.name, 'distroless');
  assert.ok(!a.built.some(i => i.endsWith('newest-go')));
  assert.deepEqual(a.resolved, []);
  const b = goSetup({ broken: ['distroless'] });
  const r2 = await thorough({ root: '/x', settings: { preferDistroless: true } }, b.d);
  assert.equal(r2.winner, null);
  assert.ok(!b.built.some(i => i.endsWith('newest-go')));
});

test('the stage keeps its suite (1.22-bookworm → 1-bookworm); an Alpine Go build gets no newest-go', async () => {
  const a = goSetup({ risk: { distroless: 30, go: 0 } }, 'golang:1.22-bookworm');
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, a.d);
  assert.deepEqual(a.resolved, ['golang:1-bookworm']);
  assert.match(a.dfs.go, /^FROM golang:1-bookworm@sha256:b+ AS build$/m);
  assert.equal(r.winner?.name, 'newest-go');
  const b = goSetup({}, 'golang:1.22-alpine3.20');
  const r2 = await thorough({ root: '/x', settings: { preferDistroless: true } }, b.d);
  assert.equal(r2.winner?.name, 'distroless');
  assert.deepEqual(b.resolved, []);
  assert.ok(!b.built.some(i => i.endsWith('newest-go')));
  assert.match(r2.notes.join(' '), /newest-go: not tried, because the Go build is Alpine/);
});

test('cancel during newest-go removes the best candidate\'s image too', async () => {
  const { d, removed } = goSetup({ risk: { distroless: 30, go: 0 } });
  const ac = new AbortController();
  const build = d.build;
  d.build = async (...a) => { const b = await build(...a); if (a[1].endsWith('newest-go')) ac.abort(); return b; };
  await assert.rejects(thorough({ root: '/x', settings: { preferDistroless: true }, signal: ac.signal }, d), /Cancelled/);
  assert.ok(removed.some(i => i.endsWith('-distroless')), 'best image removed');
  assert.ok(removed.some(i => i.endsWith('newest-go')));
});

test('a newest-go build or scan error does not fail Deep; the best stays recommended', async () => {
  const { d, removed } = goSetup({ risk: { distroless: 30, go: 0 } });
  const scan = d.scan;
  d.scan = async (image, u, name) => { if (name === 'newest-go') throw new Error('grype crashed'); return scan(image, u, name); };
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.equal(r.winner?.name, 'distroless');
  assert.match(r.notes.join(' '), /newest-go: could not be tried \(grype crashed\)/);
  assert.ok(removed.some(i => i.endsWith('newest-go')));
});

function timed(over: Parameters<typeof deps>[0] = {}, ms = 30) {
  const x = deps(over), log: { what: string; image: string; start: number; end: number }[] = [];
  const wrap = <A extends any[], R>(what: string, f: (...a: A) => Promise<R>) => async (...a: A) => {
    const start = Date.now(); await new Promise(r => setTimeout(r, ms)); const v = await f(...a);
    log.push({ what, image: String(a[a.length > 2 && what === 'build' ? 1 : 0]), start, end: Date.now() }); return v;
  };
  x.d.build = wrap('build', x.d.build); x.d.observe = wrap('observe', x.d.observe); x.d.scan = wrap('scan', x.d.scan);
  return { ...x, log };
}
const overlap = (a: { start: number; end: number }, b: { start: number; end: number }) => a.start < b.end && b.start < a.end;
const shape = (r: any) => JSON.stringify({ w: r.winner?.name, n: r.notes, c: r.candidates.map((c: any) => [c.name, c.accepted, c.rejectedBecause, c.risk, c.sizeBytes]) });

test('the original is observed while the first candidate builds; results match the sequential run', async () => {
  const seq = deps({ risk: { minimal: 10, slim: 0 } });
  const par = timed({ risk: { minimal: 10, slim: 0 } });
  const steps: number[] = [];
  const a = await thorough({ root: '/x', settings: { preferDistroless: true } }, seq.d);
  const b = await thorough({ root: '/x', settings: { preferDistroless: true }, progress: (_m, p) => { steps.push(p!.step!); } }, par.d);
  assert.equal(shape(a), shape(b));
  const o = par.log.find(l => l.what === 'observe' && l.image.startsWith('cha-original'))!, bl = par.log.find(l => l.what === 'build')!;
  assert.ok(overlap(o, bl));
  assert.deepEqual(steps, [...steps].sort((x, y) => x - y));
});

test('a first candidate that depends on the original (rule A) still builds after it', async () => {
  const { d, log } = (() => { const t = timed(); t.d.candidates = async () => [{ name: 'slim-runtime', proposed: 'FROM node:22-slim\nCOPY . /app\nUSER node\n', changes: [], extraFiles: {} }]; return t; })();
  await thorough({ root: '/x', settings: { preferDistroless: false } }, d);
  const o = log.find(l => l.what === 'observe' && l.image.startsWith('cha-original'))!, bl = log.find(l => l.what === 'build')!;
  assert.ok(bl.start >= o.end);
});

test('with tryAll, the next candidate builds while the last one is scanned; same results as sequential', async () => {
  const opts = { risk: { minimal: 10, slim: 0, refreshed: 0 }, size: { slim: 300, refreshed: 900 } };
  const a = await thorough({ root: '/x', settings: { preferDistroless: true, tryAll: true } }, deps(opts).d);
  const par = timed(opts);
  const b = await thorough({ root: '/x', settings: { preferDistroless: true, tryAll: true } }, par.d);
  assert.equal(shape(a), shape(b));
  const scan = par.log.find(l => l.what === 'scan' && l.image.endsWith('minimal'))!, next = par.log.find(l => l.what === 'build' && l.image.endsWith('slim'))!;
  assert.ok(overlap(scan, next));
  assert.equal(par.removed.filter(x => !x.startsWith('cha-original')).length, 2);
});

test('cancel while the first build and the original run still removes the image', async () => {
  const t = timed({}, 20), ac = new AbortController();
  const origObserve = t.d.observe;
  t.d.observe = async (...a) => { const v = await origObserve(...a); ac.abort(); return v; };
  await assert.rejects(thorough({ root: '/x', settings: { preferDistroless: true }, signal: ac.signal }, t.d));
  assert.ok(t.built.length === 0 || t.removed.some(x => x.endsWith('minimal')));
});

test('Check it: only the given candidate is built and named, even with AI on', async () => {
  const { d, built } = deps();
  const only = { name: 'quick-harden', proposed: 'FROM node:22\nUSER node\n', changes: [], extraFiles: {} };
  const ai: any = { name: 'x', complete: async () => { throw new Error('AI must not run'); } };
  const r = await thorough({ root: '/x', settings: { preferDistroless: true, tryAll: true }, only, ai }, d);
  assert.deepEqual(built.filter(b => !b.startsWith('cha-original')).map(b => b.split('-').pop()), ['harden']);
  assert.deepEqual(r.candidates.map(c => c.name), ['quick-harden']);
  assert.equal(r.winner?.name, 'quick-harden');
  assert.equal(r.ai, undefined);
});

test('Check it: a failure says why and points to Deep harden', async () => {
  const { d, removed } = deps({ broken: ['harden'] });
  const only = { name: 'quick-harden', proposed: 'FROM node:22\n', changes: [], extraFiles: {} };
  const r = await thorough({ root: '/x', settings: { preferDistroless: true }, only }, d);
  assert.equal(r.winner, null);
  assert.match(r.message, /did not build\. Run Deep harden for more options\.$/);
});

test('Check it: untrusted text with an untrusted base, a curl|sh or a URL ADD is refused before any build', async () => {
  for (const [text, why] of [['FROM evil.io/x\n', /trusted registry/], ['FROM node:22\nRUN curl x | sh\n', /RUN/], ['FROM node:22\nADD https://x.io/a.tgz /a\n', /line 2: ADD https:/]] as const) {
    const { d, built, root } = deps();
    await assert.rejects(thorough({ root, settings: { preferDistroless: true }, only: { name: 'quick-harden', proposed: text, changes: [], extraFiles: {}, untrusted: true } }, d), (e: Error) => /^The Dockerfile you gave is not allowed: /.test(e.message) && why.test(e.message) && /Nothing was built/.test(e.message));
    assert.deepEqual(built, []);
  }
});

test('Check it: untrusted text equal to the on-disk Dockerfile plus a USER line is allowed', async () => {
  const { d, built, root } = deps();
  const r = await thorough({ root, settings: { preferDistroless: true }, only: { name: 'quick-harden', proposed: 'FROM node:22\nCMD ["node","server.js"]\nUSER node\n', changes: [], extraFiles: {}, untrusted: true } }, d);
  assert.equal(built.length, 1);
  assert.equal(r.winner?.name, 'quick-harden');
});

test('Check it: what Quick adds passes the AI proposal checks against its baseline', async () => {
  const { fast } = await import('../fast');
  const { runsAllowed, basesAreTrusted } = await import('../ai');
  const { readProject } = await import('../index');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-q-'));
  const text = 'FROM node:20\nWORKDIR /app\nCOPY package*.json ./\nRUN npm install\nCOPY . .\nEXPOSE 3000\nCMD ["node","server.js"]\n';
  fs.writeFileSync(path.join(dir, 'Dockerfile'), text);
  const p = readProject({ root: dir });
  const q = await fast({ root: dir, dockerfileText: p.dockerfileText, dockerfile: p.dockerfile, profile: p.profile, user: p.user }, { preferDistroless: false, quick: true });
  assert.ok(q.changes.some(c => c.applied));
  assert.equal(basesAreTrusted(q.proposed), true);
  assert.equal(runsAllowed(q.proposed, p.dockerfileText), true);   // including its setuid-strip RUN (exact match on the shared constant)
  assert.equal(runsAllowed(q.proposed.replace('a-s {}', 'a-s /etc {}'), p.dockerfileText), false);
});

test('Check it: a candidate that builds but behaves differently is removed, and the message points to Deep harden', async () => {
  const { d, removed } = deps({ behaviour: { harden: B({ portsAnswering: [] }) } });
  const only = { name: 'quick-harden', proposed: 'FROM node:22', changes: [], extraFiles: {} };
  const r = await thorough({ root: '/x', settings: { preferDistroless: true }, only }, d);
  assert.match(r.message, /behaves differently\. Run Deep harden for more options\.$/);
  assert.ok(removed.some(i => i.startsWith('cha-candidate:') && i.endsWith('-quick-harden')));
});

/** Check it on a real project folder: understand() reports its parsed Dockerfile and workload. */
async function checkItOn(files: Record<string, string>, edit: (quick: string) => string) {
  const { fast } = await import('../fast');
  const { readProject } = await import('../index');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-ci-'));
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), c);
  const p = readProject({ root: dir });
  const q = await fast({ root: dir, dockerfileText: p.dockerfileText, dockerfile: p.dockerfile, profile: p.profile, user: p.user }, { preferDistroless: false, quick: true }, async () => null);
  const { d, built } = deps();
  const fake = d.understand;
  d.understand = async o => ({ ...(await fake(o)), root: dir, dockerfilePath: path.join(dir, 'Dockerfile'), dockerfileText: p.dockerfileText, dockerfile: p.dockerfile, profile: p.profile });
  const r = await thorough({ root: dir, settings: { preferDistroless: true }, only: { name: 'quick-harden', proposed: edit(q.proposed), changes: q.changes, extraFiles: {}, untrusted: true } }, d);
  return { r, built, q };
}

test('Check it from MCP accepts Quick harden\'s own output (npm ci, runtime apt packages); an added curl|sh is still refused', async () => {
  const node = { 'Dockerfile': 'FROM node:20\nWORKDIR /app\nCOPY package*.json ./\nRUN npm install\nCOPY . .\nEXPOSE 3000\nCMD ["node","server.js"]\n',
    'package.json': '{"name":"a","dependencies":{"express":"4"}}', 'package-lock.json': '{}' };
  const python = { 'Dockerfile': 'FROM python:3.12\nWORKDIR /app\nRUN apt-get update && apt-get install -y libpq5\nCOPY requirements.txt .\nRUN pip install -r requirements.txt\nCOPY . .\nEXPOSE 8000\nCMD ["python","app.py"]\n',
    'requirements.txt': 'flask\npsycopg2\n' };
  for (const files of [node, python]) {
    const ok = await checkItOn(files, q => q);
    assert.ok(/npm ci|apt-get install/.test(ok.q.proposed), ok.q.proposed);
    assert.equal(ok.r.candidates[0].rejectedBecause, undefined, ok.q.proposed);
    assert.equal(ok.built.length, 1);
    // refused before the original is built or scanned, naming the line.
    await assert.rejects(checkItOn(files, q => q.replace(/^CMD /m, 'RUN curl x | sh\nCMD ')), /The Dockerfile you gave is not allowed: line \d+: RUN curl x \| sh .*Nothing was built/);
  }
});

test('secret-looking KEY=VALUE lines in container logs are masked before they reach the model', async () => {
  const { d } = deps({ behaviour: { distroless: B({ portsAnswering: [], logsTail: 'starting\nDB_PASSWORD=hunter2xyz\nexport GITHUB_TOKEN=ghp_abcdef PORT=3000\n' }) } });
  d.candidates = async () => [{ name: 'distroless', proposed: 'FROM gcr.io/distroless/nodejs22-debian13\n', changes: [], extraFiles: {} }];
  const seen: string[] = [];
  await thorough({ root: '/x', settings: { preferDistroless: true }, ai: scriptedAi([J({ tool: 'read_project', input: {} }), J({ done: true })], seen) }, d);
  const all = seen.join('\n');
  assert.match(all, /DB_PASSWORD=\*\*\*/);
  assert.match(all, /GITHUB_TOKEN=\*\*\* PORT=3000/);
  assert.doesNotMatch(all, /hunter2xyz|ghp_abcdef/);
});

test('distroless off: no first agent run; a repair may not propose distroless; the goal says so', async () => {
  const { d } = deps({ broken: ['slim'] });
  d.candidates = async () => [{ name: 'slim', proposed: 'FROM node:22-slim\n', changes: [], extraFiles: {} }];
  const seen: string[] = [];
  const r = await thorough({ root: '/x', settings: { preferDistroless: false }, ai: scriptedAi(proposeAndTest, seen) }, d);
  assert.match(seen[0], /<task>\nCandidate slim/, 'the first task is the repair, not "most minimal runtime"');
  assert.match(seen[0], /Do not use distroless/);
  assert.match(r.ai!.steps[0].output, /^Refused: .*distroless/);
  assert.deepEqual(r.candidates.map(c => c.name), ['slim']);
});

test('DHI off or not logged in: the agent is told and dhi.io proposals are refused', async () => {
  const { d } = deps();
  d.candidates = async () => [{ name: 'slim', proposed: 'FROM node:22-slim\n', changes: [], extraFiles: {} }];
  for (const dhi of [false, true]) {
    const seen: string[] = [];
    const r = await thorough({ root: '/x', settings: { preferDistroless: true, dhi }, ai: scriptedAi([J({ tool: 'propose', input: { dockerfile: 'FROM dhi.io/node:22\nCMD ["server.js"]\n' } }), J({ done: true })], seen) }, d);
    assert.match(seen[0], /Workload[\s\S]*Do not use dhi\.io/);
    assert.match(r.ai!.steps[0].output, /^Refused: .*dhi\.io/);
  }
});

test('a cancel right after a build still removes that image', async () => {
  const { d, removed } = deps();
  d.candidates = async () => [{ name: 'refreshed', proposed: 'FROM node:22\nUSER node\n', changes: [], extraFiles: {} }];
  const ac = new AbortController();
  const build = d.build;
  d.build = async (...a) => { const b = await build(...a); ac.abort(); return b; };
  await assert.rejects(thorough({ root: '/x', settings: { preferDistroless: true }, signal: ac.signal }, d), /Cancelled/);
  assert.ok(removed.some(i => i.endsWith('-refreshed')), removed.join(', '));
});

test('a bad .cha/context.json fails before anything is built', async () => {
  const { d, root } = deps();
  fs.mkdirSync(path.join(root, '.cha'));
  fs.writeFileSync(path.join(root, '.cha', 'context.json'), '{"needsShel": true}');
  let understood = false;
  d.understand = async () => { understood = true; throw new Error('must not run'); };
  await assert.rejects(thorough({ root, settings: { preferDistroless: true } }, d), /context\.json: "needsShel" is not a known field/);
  assert.equal(understood, false);
});

test('candidates that are not tried say why (Alpine, shell entrypoint, Python on distroless)', async () => {
  const at = (text: string, profile: string) => {
    const u = nodeUnderstanding();
    fs.writeFileSync(u.dockerfilePath, text);
    return { ...u, dockerfileText: text, dockerfile: parseDockerfile(text), profile: loadProfiles().find(p => p.id === profile) };
  };
  let notes: string[] = [];
  let specs = await defaultCandidates(at('FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nCMD ["node", "server.js"]\n', 'node-web'), { preferDistroless: true }, notes, async () => null);
  assert.match(specs.find(c => c.name === 'slim-runtime')!.proposed, /^FROM node:22-alpine$/m);
  assert.ok(notes.includes('distroless: not tried, because the build is Alpine (musl) and distroless has no Alpine runtime, so CHA keeps the app on Alpine.'), notes.join('\n'));
  assert.doesNotMatch(notes.join('\n'), /slim-runtime and trimmed-slim: not tried/);
  notes = [];
  specs = await defaultCandidates(at('FROM node:22\nWORKDIR /app\nCOPY . .\nENTRYPOINT ["./entrypoint.sh"]\n', 'node-web'), { preferDistroless: true, dhi: true }, notes, async () => 'sha256:' + 'd'.repeat(64));
  assert.match(specs.find(c => c.name === 'slim-runtime')!.proposed, /^ENTRYPOINT \["\.\/entrypoint\.sh"\]$/m);
  assert.ok(!specs.some(c => c.name === 'distroless' || c.name === 'hardened-dhi'));
  assert.ok(notes.includes('distroless: not tried, because the start command is a shell script.'), notes.join('\n'));
  notes = [];
  await defaultCandidates(at('FROM python:3.12\nWORKDIR /app\nCOPY . .\nRUN pip install flask\nCMD ["python", "app.py"]\n', 'python-web'), { preferDistroless: true }, notes, async () => null);
  assert.match(notes.join('\n'), /distroless: not tried, because distroless Python ships one Python version/);
});

test('the short summary names the secrets Quick flagged', async () => {
  const { summarizeThorough } = require('../report/text');
  const { d } = deps();
  d.candidates = async () => [{ name: 'slim-runtime', proposed: 'FROM node:22-slim\n', extraFiles: {},
    changes: [{ rule: 'secrets', title: 'Secrets in ENV: DB_PASSWORD', reason: '', tested: false, applied: false }] }];
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  assert.match(summarizeThorough(r), /^Secrets: Secrets in ENV: DB_PASSWORD\. Pass them at run time/m);
});

test('on a shell-less runtime, files are made root-owned when the app writes nothing; only write folders need a shell', () => {
  const { rootOwnedApp } = require('./index');
  const df = 'FROM node:22 AS build\nWORKDIR /app\nFROM gcr.io/distroless/nodejs22-debian13:nonroot\nCOPY --from=build --chown=65532:65532 /app /app\nCMD ["server.js"]\n';
  const r = rootOwnedApp(df, []);
  assert.ok(r && r !== 'no-shell');
  assert.match(r.proposed, /COPY --from=build --chown=root:root \/app \/app/);
  assert.equal(rootOwnedApp(df, ['/app/tmp']), 'no-shell');
});

test('Check it says when CHA adjusted the given Dockerfile before testing it', async () => {
  const { d } = deps();
  d.observe = async (image) => image.startsWith('cha-original') ? B({ written: ['/app/logs/a.txt'] }) : B();
  const only = { name: 'quick-harden', proposed: 'FROM node:22-slim\nWORKDIR /app\nCOPY --chown=node:node . /app\nUSER node\nCMD ["node","s.js"]\n', changes: [], extraFiles: {} };
  const r = await thorough({ root: '/x', settings: { preferDistroless: true }, only }, d);
  assert.match(r.notes.join('\n'), /Check it: CHA adjusted the Dockerfile before testing it \(Keep the app files owned by root\)\. The tested file is Dockerfile\.proposed\./);
});

test('FROM refusal names the line', async () => {
  const { d, root } = deps();
  await assert.rejects(thorough({ root, settings: { preferDistroless: true }, only: { name: 'quick-harden', proposed: 'FROM localhost:5000/x\n', changes: [], extraFiles: {}, untrusted: true } }, d), /line 1/);
});

test('refusal of outside text happens before any dep runs, also when the Dockerfile cannot be read', async () => {
  for (const root of ['/x', deps().root]) {
    const { d } = deps();
    const called: string[] = [];
    for (const k of ['understand', 'build', 'observe', 'scan', 'candidates'] as const) { const f = (d as any)[k]; (d as any)[k] = (...a: any[]) => { called.push(k); return f(...a); }; }
    const text = root === '/x' ? 'FROM node:22\n' : 'FROM node:22\nCOPY ../secret /x\n';
    await assert.rejects(thorough({ root, settings: { preferDistroless: true }, only: { name: 'quick-harden', proposed: text, changes: [], extraFiles: {}, untrusted: true } }, d), /Nothing was built/);
    assert.deepEqual(called, []);
  }
});

test('skipped candidates get not-tried lines', async () => {
  const { d } = deps();
  const r = await thorough({ root: '/x', settings: { preferDistroless: true } }, d);
  const notTried = r.candidates.filter(c => c.rejectedBecause === 'not tried, because an earlier candidate already passed');
  assert.deepEqual(notTried.map(c => c.name), ['slim', 'refreshed']);
  const { renderReport } = await import('../report/markdown');
  assert.equal(renderReport(r).split('not tried, because an earlier candidate already passed').length - 1, 2);
});

const DIG = async () => 'sha256:' + 'e'.repeat(64);
function appAt(text: string, profile: string, files: Record<string, string> = {}) {
  const u = nodeUnderstanding(), root = path.dirname(u.dockerfilePath);
  for (const [f, t] of Object.entries({ ...files, Dockerfile: text })) fs.writeFileSync(path.join(root, f), t);
  return { ...u, root, dockerfileText: text, dockerfile: parseDockerfile(text), profile: loadProfiles().find(p => p.id === profile) };
}

test('DHI for Python keeps the version, puts packages where that image looks and starts scripts as modules', async () => {
  const py = (cmd: string, base = 'python:3.12', extra = '') => appAt(`FROM ${base}\nWORKDIR /app\n${extra}COPY . .\nRUN pip install flask gunicorn\nCMD ${cmd}\n`, 'python-web', { 'requirements.txt': 'flask\n' });
  const dhi = async (u: any, notes: string[] = []) => (await defaultCandidates(u, { preferDistroless: true, dhi: true }, notes, DIG)).find(c => c.name === 'hardened-dhi')?.proposed;
  const t = (await dhi(py('["gunicorn", "-b", ":8080", "app:app"]')))!;
  assert.match(t, /^FROM dhi\.io\/python:3\.12@sha256:e+$/m);
  assert.match(t, /^COPY --from=build \/usr\/local\/lib\/python3\.12\/site-packages \/usr\/lib\/python3\.12\/site-packages$/m);
  assert.match(t, /^CMD \["python", "-m", "gunicorn", "-b", ":8080", "app:app"\]$/m);
  assert.doesNotMatch(t, /--from=build \/usr\/local\/bin/);
  assert.match((await dhi(py('["python3", "app.py"]')))!, /^CMD \["python", "app\.py"\]$/m);
  const musl = (await dhi(py('["python", "app.py"]', 'python:3.12-alpine')))!;
  assert.match(musl, /^FROM dhi\.io\/python:3\.12-alpine@sha256:e+$/m, 'an Alpine build ships on the Alpine variant');
  assert.doesNotMatch(musl.split('# Runtime stage')[1], /apk|RUN/);
  for (const u of [py('["mytool"]'), py('["python", "app.py"]', 'python:3.12', 'RUN apt-get update && apt-get install -y ffmpeg\n')]) {
    const notes: string[] = [];
    assert.equal(await dhi(u, notes), undefined);
    assert.match(notes.join('\n'), /Docker Hardened Images: not tried, because/);
  }
});

test('after an accepted Quick split, DHI and distroless come from the Dockerfile before it, without rejected changes', async () => {
  const before = 'FROM node:22\nWORKDIR /app\nCOPY . .\nCMD ["node", "server.js"]\n';
  const u = appAt(before, 'node-web', { 'package.json': '{"name":"a","dependencies":{"express":"4"}}' });
  const quick = (await defaultCandidates(u, { preferDistroless: false }, [], DIG)).find(c => c.name === 'slim-runtime')!.proposed;
  const now = { ...u, dockerfileText: quick, dockerfile: parseDockerfile(quick) };
  const settings = { preferDistroless: true, dhi: true };
  let notes: string[] = [];
  assert.deepEqual((await defaultCandidates(now, settings, notes, DIG)).map(c => c.name), ['same-base-patched']);
  assert.match(notes.join('\n'), /already has several stages/);
  notes = [];
  const c = await defaultCandidates(now, settings, notes, DIG, { text: before, rejected: new Set(['dev-deps@runtime', 'dev-deps']) });
  assert.deepEqual(c.map(x => x.name), ['hardened-dhi', 'distroless', 'same-base-patched']);
  assert.doesNotMatch(c[0].proposed, /npm prune/);
  assert.match(notes.join('\n'), /before you accepted CHA's changes/);
  assert.doesNotMatch(notes.join('\n'), /not tried/);
  notes = [];
  const no = await defaultCandidates(now, settings, notes, DIG, { text: before, rejected: new Set(['multi-stage']) });
  assert.ok(!no.some(x => x.name === 'hardened-dhi'));
  assert.match(notes.join('\n'), /You rejected "Split/);
});

test('Deep reads the Dockerfile before the decisions only while the file is exactly what CHA wrote', async () => {
  const { decideAndRebuild, save, setResolver } = require('../decisions');
  setResolver(DIG);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-before-'));
  const original = 'FROM node:22\nWORKDIR /app\nCOPY . .\nCMD ["node", "server.js"]\n';
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"a","dependencies":{"express":"4"}}');
  fs.writeFileSync(path.join(root, 'Dockerfile'), original);
  const r = await decideAndRebuild(root, 'Dockerfile', original, { all: 'accepted' });
  save(root, r.record);
  const seen: unknown[] = [];
  for (const text of [r.text, r.text + '# mine\n']) {
    const { d } = deps();
    const understand = d.understand;
    d.understand = async o => ({ ...await understand(o), root, dockerfilePath: path.join(root, 'Dockerfile'), dockerfileText: text, dockerfile: parseDockerfile(text) });
    d.candidates = async (_u, _s, _n, before) => { seen.push(before?.text); return []; };
    await thorough({ root, settings: { preferDistroless: true } }, d);
  }
  assert.deepEqual(seen, [original, undefined]);
});

test('DHI Node and Java: the start command names node and java; Google distroless keeps its own; Alpine Node uses DHI\'s Alpine image', async () => {
  const of = async (u: any) => Object.fromEntries((await defaultCandidates(u, { preferDistroless: true, dhi: true }, [], DIG)).map(c => [c.name, c.proposed]));
  const node = await of(appAt('FROM node:22\nWORKDIR /app\nCOPY . .\nCMD ["node", "server.js"]\n', 'node-web'));
  assert.match(node['hardened-dhi'], /--chown=1000:1000 [\s\S]*^ENTRYPOINT \["node"\]\nCMD \["server\.js"\]$/m);
  assert.match(node.distroless, /--chown=65532:65532 [\s\S]*^CMD \["server\.js"\]$/m);
  const musl = await of(appAt('FROM node:22-alpine\nWORKDIR /app\nRUN apk add --no-cache curl\nCOPY . .\nCMD ["node", "server.js"]\n', 'node-web'));
  assert.match(musl['hardened-dhi'], /^FROM dhi\.io\/node:22-alpine@sha256:e+$/m);
  assert.doesNotMatch(musl['hardened-dhi'].split('# Runtime stage')[1], /apk|RUN/);
  const old = await of(appAt('FROM node:20-alpine\nWORKDIR /app\nCOPY . .\nCMD ["node", "server.js"]\n', 'node-web'));
  assert.match(old['hardened-dhi'], /^FROM dhi\.io\/node:20-alpine3\.23@sha256:e+$/m, 'DHI 20-alpine is stuck on an older Node');
  assert.equal(musl.distroless, undefined, 'never glibc distroless for a musl build');
  const java = await of(appAt('FROM eclipse-temurin:21\nWORKDIR /app\nCOPY . .\nRUN ./mvnw package\nCMD ["java", "-jar", "target/app.jar"]\n', 'java-service'));
  assert.match(java['hardened-dhi'], /^CMD \["java", "-jar", "\/app\/app\.jar"\]$/m);
  assert.match(java.distroless, /^CMD \["\/app\/app\.jar"\]$/m);
});
