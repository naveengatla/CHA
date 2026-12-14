import test from 'node:test';
import assert from 'node:assert/strict';
import { main, formatFast } from './cli';

function io() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
}

test('no command prints usage and exits 1', async () => {
  const t = io();
  assert.equal(await main([], t.io), 1);
  assert.match(t.err.join('\n'), /Usage:[\s\S]*cha quick[\s\S]*cha deep/);
});

const fastDeps = (seen: any): any => ({
  understand: async () => ({}) as any, summarize: () => '',
  readProject: (o: any) => { seen.project = o; return { dockerfileText: 'FROM x', dockerfile: { args: {}, stages: [] }, profile: null, user: 'root', root: o.root } as any; },
  fast: async (i: any, s: any) => { seen.settings = s; return { proposed: 'FROM y\n', changes: [{ rule: 'pin-base', title: 'Pin y', reason: 'r', tested: false, applied: true }, { rule: 'major-upgrade', title: 'Up', reason: 'u', tested: false, applied: false }], extraFiles: { '.dockerignore': '.git\n' } }; },
});

test('fast prints the proposed Dockerfile and the change list, marking suggestions not applied', async () => {
  const t = io(), seen: any = {};
  assert.equal(await main(['quick', 'proj'], t.io, fastDeps(seen)), 0);
  const text = t.out.join('\n');
  assert.match(text, /FROM y/);
  assert.match(text, /\+ Pin y/);
  assert.match(text, /\? Up \(suggested, not applied\)/);
  assert.match(text, /not built or tested/i);
  assert.equal(seen.settings.quick, true);
});

test('fast --write saves Dockerfile.proposed and extra files under .cha/fast, never touching the Dockerfile', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-cli-'));
  await main(['quick', root, '--write'], io().io, fastDeps({}));
  assert.equal(fs.readFileSync(path.join(root, '.cha', 'suggest', 'Dockerfile.proposed'), 'utf8'), 'FROM y\n');
  assert.equal(fs.readFileSync(path.join(root, '.cha', 'suggest', '.dockerignore'), 'utf8'), '.git\n');
  assert.ok(!fs.existsSync(path.join(root, 'Dockerfile')));
});

test('a core error becomes one plain line and exit 1, no stack trace', async () => {
  const t = io();
  const code = await main(['deep', '.'], t.io, { understand: async () => ({}) as any, summarize: () => '', thorough: async () => { throw new Error('Docker is installed but not running.'); } });
  assert.equal(code, 1);
  assert.deepEqual(t.err, ['Docker is installed but not running.']);
});

test('thorough passes the options through and prints the message plus where the report is', async () => {
  const t = io(); let got: any;
  const deps: any = { understand: async () => ({}), summarize: () => '',
    thorough: async (o: any) => { got = o; return { message: 'Recommended: the "slim" candidate.', workDir: '/p/.cha/runs/1', winner: { name: 'slim', findings: [] }, behaviorVerified: true, candidates: [], notes: [], original: { findings: [] }, understand: { image: { user: 'root' }, findings: { os: [], app: [] } } }; } };
  const code = await main(['deep', '/p', '--try-all', '--no-distroless', '--env-file', '.env.example', '--health', '/healthz'], t.io, deps);
  assert.equal(code, 0);
  assert.equal(got.context, undefined);
  assert.deepEqual(got.settings, { preferDistroless: false, tryAll: true, dhi: false });
  assert.equal(got.envFile, '.env.example');
  assert.equal(got.healthPath, '/healthz');
  assert.match(t.out.join('\n'), /Recommended: the "slim" candidate\.[\s\S]*report\.md/);
});

test('a relative folder becomes absolute, so VS Code recognises a Deep run made from the command line', async () => {
  let got: any;
  const deps: any = { thorough: async (o: any) => { got = o; throw new Error('stop'); } };
  for (const argv of [['deep', '.'], ['deep']]) { await main(argv, io().io, deps); assert.equal(got.root, process.cwd()); }
});

test('deep --context reads an owner context file and refuses a bad one', async () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-cli-'));
  const good = path.join(dir, 'good.json'), bad = path.join(dir, 'bad.json');
  fs.writeFileSync(good, JSON.stringify({ needsShell: true }));
  fs.writeFileSync(bad, JSON.stringify({ needsShell: 1 }));
  let got: any;
  const deps: any = { thorough: async (o: any) => { got = o; return { message: 'm', workDir: '/w', winner: null, candidates: [], notes: [], original: { findings: [] }, understand: { image: { user: 'root' }, findings: { os: [], app: [] } } }; } };
  assert.equal(await main(['deep', '/p', '--context', good], io().io, deps), 0);
  assert.deepEqual(got.context, { needsShell: true });
  const t = io();
  assert.equal(await main(['deep', '/p', '--context', bad], t.io, deps), 1);
  assert.match(t.err.join('\n'), /needsShell/);
});

test('deep prints a still-working line every 30 s while a step runs, and stops at the end', async (tc) => {
  tc.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  let release!: () => void;
  const deps: any = { thorough: async (o: any) => { o.progress('Building', { step: 1, total: 3 }); await new Promise<void>(r => { release = r; }); return {}; } };
  const t = io();
  const done = main(['deep', '/p', '--json'], t.io, deps);
  for (const ms of [30_000, 30_000, 5_000]) tc.mock.timers.tick(ms);
  release();
  assert.equal(await done, 0);
  tc.mock.timers.tick(120_000);
  assert.deepEqual(t.err, ['[1/3] Building', '… still working (0:30)', '… still working (1:00)']);
});

test('the old scan, suggest and verify commands are gone', async () => {
  for (const c of ['scan', 'suggest', 'verify']) assert.equal(await main([c, '.'], io().io), 1);
});

test('quick --all --write applies only line fixes in every Dockerfile (pins looked up) and lists the structural changes left', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-cli-all-'));
  fs.mkdirSync(path.join(root, 'api'));
  const web = 'FROM node:22\nWORKDIR /app\nCOPY . .\nRUN apt install curl\nCMD ["node", "server.js"]\n';
  const api = 'FROM python:3.12\nMAINTAINER me@example.com\nCMD ["python", "app.py"]\n';
  fs.writeFileSync(path.join(root, 'Dockerfile'), web);
  fs.writeFileSync(path.join(root, 'api', 'Dockerfile'), api);
  const looked: string[] = [];
  const deps: any = { understand: async () => ({}), summarize: () => '', resolve: async (ref: string) => { looked.push(ref); return ref.startsWith('node') ? 'sha256:abc' : null; } };

  const dry = io();
  assert.equal(await main(['quick', root, '--all'], dry.io, deps), 0);
  assert.equal(fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8'), web);
  assert.match(dry.out.join('\n'), /^Dockerfile: would apply 2 line fixes\n {2}\+ Pin node:22 by digest/);
  assert.deepEqual(looked, []);

  const t = io();
  assert.equal(await main(['quick', root, '--all', '--write'], t.io, deps), 0);
  const fixed = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
  assert.match(fixed, /^FROM node:22@sha256:abc\n/);
  assert.match(fixed, /apt-get install -y --no-install-recommends curl/);
  assert.doesNotMatch(fixed, /^USER /m);                       // structural: left for Quick harden
  const fixedApi = fs.readFileSync(path.join(root, 'api', 'Dockerfile'), 'utf8');
  assert.match(fixedApi, /^FROM python:3\.12\n/);               // lookup failed: pin not written
  assert.match(fixedApi, /LABEL org\.opencontainers\.image\.authors="me@example.com"/);
  const text = t.out.join('\n');
  assert.match(text, /could not look up python:3\.12/);
  assert.match(text, /structural change/);
  assert.match(text, /cha quick .*--dockerfile/);
});

test('quick --all exits 1 when a Dockerfile could not be read', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-cli-all-err-'));
  fs.writeFileSync(path.join(root, 'Dockerfile'), 'FROM debian:12\nCMD ["x"]\n');
  const t = io();
  const deps: any = { understand: async () => ({}), summarize: () => '', readProject: () => { throw new Error('boom'); } };
  assert.equal(await main(['quick', root, '--all'], t.io, deps), 1);
  assert.match(t.out.join('\n'), /Dockerfile: boom/);
});

test('secrets mean no already-follows header', () => {
  const ch = (_n: number) => ({ rule: 'secrets', title: 't', reason: 'r', tested: false as const, applied: false });
  const one = formatFast({ proposed: 'FROM x\n', changes: [ch(1)], extraFiles: {} });
  assert.doesNotMatch(one, /already follows/);
  assert.match(one, /No automatic changes; 1 thing needs your decision/);
  assert.match(formatFast({ proposed: 'FROM x\n', changes: [ch(1), ch(2)], extraFiles: {} }), /2 things need your decision/);
});

test('cli reports folder named Dockerfile and bad FROM', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), cp = await import('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-cli-'));
  fs.mkdirSync(path.join(root, 'x', 'Dockerfile'), { recursive: true });
  fs.mkdirSync(path.join(root, 'y'));
  fs.writeFileSync(path.join(root, 'y', 'Dockerfile'), 'FROM \u0000\n');
  const r = cp.spawnSync(process.execPath, [path.join(__dirname, 'cli.js'), 'quick', root, '--all'], { encoding: 'utf8' });
  const text = r.stdout + r.stderr;
  assert.equal(r.status, 1, text);
  assert.match(text, /x[\/]Dockerfile.*is a folder/);
  assert.match(text, /y\/Dockerfile.*FROM/);
});
