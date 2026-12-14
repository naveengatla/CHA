import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { understand, parseInspect, readProject } from './index';
import { RunResult, RunOptions, Cancelled } from '../docker/run';
import { setCacheDir } from './scan';
import { validateProfile } from '../knowledge/profiles';

const inspectJson = JSON.stringify([{
  Id: 'sha256:abc', RepoDigests: [], Os: 'linux', Architecture: 'amd64', Size: 123456789,
  RootFS: { Layers: ['a', 'b', 'c'] },
  Config: { User: '', ExposedPorts: { '3000/tcp': {} }, Entrypoint: null, Cmd: ['node', 'server.js'], Env: ['PATH=/usr/bin', 'DB_PASSWORD=hunter2'], Healthcheck: null },
}]);
const syftJson = JSON.stringify({ artifacts: [{ name: 'openssl', version: '3.0.15-1', type: 'deb' }], distro: { id: 'debian', versionID: '12' } });
const grypeJson = JSON.stringify({ matches: [{ vulnerability: { id: 'CVE-1', severity: 'Critical', fix: { versions: ['3.0.16'] } }, artifact: { name: 'openssl', version: '3.0.15-1', type: 'deb' } }] });

beforeEach(() => setCacheDir(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cha-shared-')), 'scan-cache')));

function runner(opts: { dockerUp?: boolean; id?: string; inspect?: Record<string, string> } = {}) {
  const calls: string[][] = [];
  const r = async (cmd: string, args: string[], _o?: RunOptions): Promise<RunResult> => {
    calls.push([cmd, ...args]);
    const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '', timedOut: false, truncated: false, notFound: false });
    if (cmd === 'docker' && args[0] === 'version') return opts.dockerUp === false ? { ...ok(), code: 1 } : ok('29.1.0');
    if (cmd === 'docker' && args[0] === 'image' && args[1] === 'inspect') return ok(opts.inspect?.[args[2]] ?? (opts.id ? inspectJson.replace('sha256:abc', opts.id) : inspectJson));
    if (cmd === 'syft') return ok(syftJson);
    if (cmd === 'grype') return ok(grypeJson);
    return ok();
  };
  return { calls, r };
}

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-proj-'));
  fs.writeFileSync(path.join(root, 'Dockerfile'), 'FROM node:22\nCOPY . .\nEXPOSE 3000\nCMD ["node","server.js"]\n');
  fs.writeFileSync(path.join(root, 'package.json'), '{"dependencies":{"express":"4"}}');
  return root;
}
const node = validateProfile({ id: 'node', title: 'Node.js', stance: 'standard', versionRule: 'major', detect: { files: ['package.json'], baseImages: ['node'] },
  runtimeBases: {}, alwaysKeep: [], knownRemovable: [], hardening: [] }, 'node.json');

test('parseInspect keeps env names but never env values', () => {
  const i = parseInspect(inspectJson);
  assert.deepEqual(i.envNames, ['PATH', 'DB_PASSWORD']);
  assert.ok(!JSON.stringify(i).includes('hunter2'));
  assert.deepEqual(i.ports, [3000]);
  assert.equal(i.user, 'root');
  assert.equal(i.layers, 3);
});

test('understand builds the Dockerfile in its own folder, scans it, and matches a profile', async () => {
  const root = project();
  const { calls, r } = runner();
  const u = await understand({ root, runner: r, profiles: [node], runId: 't1' });
  const build = calls.find(c => c[0] === 'docker' && c[1] === 'build')!;
  assert.ok(build.includes('-f') && build[build.length - 1] === root, 'builds with the project folder as context');
  assert.equal(u.image.ref, 'cha-original:t1');
  assert.equal(u.profile?.id, 'node');
  assert.equal(u.finalBase, 'node:22');
  assert.equal(u.findings.os.length, 1);
  assert.equal(u.risk, 10);
  assert.equal(u.kind, 'service');
});

test('understand builds from a copy whose ignore file keeps CHA output (.cha) out of the image, plus the project .dockerignore', async () => {
  const root = project();
  fs.writeFileSync(path.join(root, '.dockerignore'), 'node_modules\n');
  const { calls, r } = runner();
  const u = await understand({ root, runner: r, profiles: [node], runId: 't9' });
  const build = calls.find(c => c[0] === 'docker' && c[1] === 'build')!;
  const df = build[build.indexOf('-f') + 1];
  assert.equal(path.dirname(df), u.workDir);
  assert.equal(fs.readFileSync(df, 'utf8'), fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8'));
  assert.deepEqual(fs.readFileSync(df + '.dockerignore', 'utf8').split('\n').filter(Boolean), ['node_modules', '.cha']);
});

test('understand on an image only (no Dockerfile) skips the build', async () => {
  const { calls, r } = runner();
  const u = await understand({ root: fs.mkdtempSync(path.join(os.tmpdir(), 'cha-empty-')), image: 'redis:7', runner: r, profiles: [node], runId: 't2' });
  assert.ok(!calls.some(c => c[1] === 'build'));
  assert.equal(u.image.ref, 'redis:7');
  assert.equal(u.dockerfile, undefined);
});

test('understand asks which Dockerfile when there are several', async () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'Dockerfile.prod'), 'FROM node:22-slim');
  await assert.rejects(understand({ root, runner: runner().r, profiles: [node] }), /Several Dockerfiles.*Dockerfile.*Dockerfile\.prod/);
});

test('understand stops with one plain sentence when Docker is not running', async () => {
  await assert.rejects(understand({ root: project(), runner: runner({ dockerUp: false }).r, profiles: [node] }), /^Error: Docker is installed but not running/);
});

test('readProject is static: reads the Dockerfile, matches a profile, takes the user from USER', () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'Dockerfile'), 'FROM node:22\nUSER node\nCMD ["node","server.js"]\n');
  const p = readProject({ root, profiles: [node] });
  assert.equal(p.profile?.id, 'node');
  assert.equal(p.user, 'node');
  assert.equal(p.dockerfile.stages.length, 1);
  assert.equal(readProject({ root: project(), profiles: [node] }).user, 'root');
});

test('understand warns about secret-looking ARG/ENV names in the Dockerfile', async () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'Dockerfile'), 'FROM node:22\nARG NPM_TOKEN\nENV API_KEY=abc\n');
  const u = await understand({ root, runner: runner().r, profiles: [node], runId: 't3' });
  assert.deepEqual(u.warnings.filter(w => w.startsWith('Secret')).length, 2);
});

test("without a project .dockerignore, CHA's build uses the candidate's proposed one (what ships after Accept)", async () => {
  const { writeBuildFile } = await import('./index');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-wbf-'));
  const f = writeBuildFile(path.join(root, '.cha', 'runs', 'x'), 'Dockerfile.slim', 'FROM a\n', root, '.git\n.env\n');
  assert.deepEqual(fs.readFileSync(f + '.dockerignore', 'utf8').split('\n').filter(Boolean), ['.git', '.env', '.cha']);
  fs.writeFileSync(path.join(root, '.dockerignore'), 'node_modules\n');
  const g = writeBuildFile(path.join(root, '.cha', 'runs', 'x'), 'Dockerfile.slim', 'FROM a\n', root, '.git\n');
  assert.deepEqual(fs.readFileSync(g + '.dockerignore', 'utf8').split('\n').filter(Boolean), ['node_modules', '.cha'], "the project's own file wins");
});

test('readProject checks draft text (an agent writing a new Dockerfile) instead of reading the file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-draft-'));
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  const p = readProject({ root, text: 'FROM node:22\nUSER app\n', profiles: [node] });
  assert.equal(p.dockerfileText, 'FROM node:22\nUSER app\n');
  assert.equal(p.dockerfilePath, path.join(root, 'Dockerfile'));
  assert.equal(p.profile?.id, 'node');
  assert.equal(p.user, 'app');
});

test('understand saves a small summary (understand.json) so the sidebar can show the last scan without rerunning it', async () => {
  const root = project();
  const u = await understand({ root, runner: runner().r, profiles: [node], runId: 't10' });
  const s = JSON.parse(fs.readFileSync(path.join(u.workDir, 'understand.json'), 'utf8'));
  assert.match(s.textHash, /^[0-9a-f]{64}$/);
  assert.deepEqual({ ...s, when: 'x', textHash: 'h' }, { textHash: 'h', dockerfile: 'Dockerfile', when: 'x', sizeBytes: 123456789, critical: 1, high: 0, user: 'root' });
});

test('a second Understand of an unchanged image reuses the scan (build is cached by Docker, scan by CHA)', async () => {
  const root = project();
  await understand({ root, runner: runner().r, profiles: [node], runId: 't11' });
  const again = runner();
  const u = await understand({ root, runner: again.r, profiles: [node], runId: 't12' });
  assert.equal(again.calls.filter(c => c[0] === 'syft' || c[0] === 'grype').length, 0);
  assert.equal(u.findings.os.length, 1);
});

test('a rebuild with a new image ID but the same layers reuses the scan (containerd image store)', async () => {
  const root = project();
  await understand({ root, runner: runner({ id: 'sha256:first' }).r, profiles: [node], runId: 'u1a' });
  const again = runner({ id: 'sha256:second' });
  await understand({ root, runner: again.r, profiles: [node], runId: 'u1b' });
  assert.equal(again.calls.filter(c => c[0] === 'syft' || c[0] === 'grype').length, 0);
});

test('Understand removes the image it built, unless asked to keep it (Thorough)', async () => {
  const root = project();
  const a = runner();
  await understand({ root, runner: a.r, profiles: [node], runId: 'u4a' });
  assert.ok(a.calls.some(c => c.join(' ') === 'docker image rm -f cha-original:u4a'));
  const b = runner();
  await understand({ root, runner: b.r, profiles: [node], runId: 'u4b', keepImage: true });
  assert.ok(!b.calls.some(c => c[1] === 'image' && c[2] === 'rm'));
});

test('ports that only the base image exposes, with the start command replaced, read as a job', async () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'Dockerfile'), 'FROM node:22\nCOPY . .\nCMD ["node","train.js"]\n');
  const u = await understand({ root, runner: runner().r, profiles: [node], runId: 'u5' });
  assert.equal(u.kind, 'job');
  assert.ok(u.warnings.some(w => /3000.*base image/.test(w)));
});

test('base-image layers are read so app dependencies are told apart from what the base ships', async () => {
  const root = project();
  const base = JSON.stringify([{ Id: 'sha256:base', RootFS: { Layers: ['a', 'b'] }, Config: {} }]);
  const { calls, r } = runner({ inspect: { 'node:22': base } });
  await understand({ root, runner: r, profiles: [node], runId: 'u3' });
  assert.ok(calls.some(c => c.join(' ') === 'docker image inspect node:22'));
});

test('a base BuildKit pulled but the image list lacks is pulled, so its layers can still be read', async () => {
  const root = project();
  const base = JSON.stringify([{ Id: 'sha256:base', RootFS: { Layers: ['a', 'b'] }, Config: {} }]);
  const calls: string[][] = [];
  let pulled = false;
  const inner = runner({ inspect: { 'node:22': base } }).r;
  const r = async (cmd: string, args: string[], o?: RunOptions): Promise<RunResult> => {
    calls.push([cmd, ...args]);
    if (args[0] === 'pull') pulled = true;
    if (args.join(' ') === 'image inspect node:22' && !pulled) return { code: 1, stdout: '', stderr: 'No such image', timedOut: false, truncated: false, notFound: false };
    return inner(cmd, args, o);
  };
  await understand({ root, runner: r, profiles: [node], runId: 'u3p' });
  assert.ok(calls.some(c => c.join(' ') === 'docker pull -q node:22'));
  assert.equal(calls.filter(c => c.join(' ') === 'docker image inspect node:22').length, 2);
  const u = await understand({ root, runner: r, profiles: [node], runId: 'u3p2' });
  assert.ok(!u.warnings.some(w => /pulled/.test(w)), 'already present now: nothing pulled');
});

test('a base CHA pulled is named, with how to remove it', async () => {
  const root = project();
  const base = JSON.stringify([{ Id: 'sha256:base', RootFS: { Layers: ['a', 'b'] }, Config: {} }]);
  let pulled = false;
  const inner = runner({ inspect: { 'node:22': base } }).r;
  const r = async (cmd: string, args: string[], o?: RunOptions): Promise<RunResult> => {
    if (args[0] === 'pull') pulled = true;
    if (args.join(' ') === 'image inspect node:22' && !pulled) return { code: 1, stdout: '', stderr: 'No such image', timedOut: false, truncated: false, notFound: false };
    return inner(cmd, args, o);
  };
  const u = await understand({ root, runner: r, profiles: [node], runId: 'r6' });
  assert.ok(u.warnings.some(w => /pulled the base image node:22.*docker image rm node:22/.test(w)));
});

test('scanning an image from a project folder takes the workload from that Dockerfile, the base only from the image label', async () => {
  const root = project();
  const { calls, r } = runner();
  const u = await understand({ root, image: 'myapp:1', runner: r, profiles: [node], runId: 'n5' });
  assert.equal(u.profile?.id, 'node');
  assert.equal(u.finalBase, undefined, 'the image may come from another Dockerfile: no label, no base');
  assert.ok(!calls.some(c => c.join(' ') === 'docker image inspect node:22'));
  const labelled = inspectJson.replace('"Healthcheck":null', '"Healthcheck":null,"Labels":{"org.opencontainers.image.base.name":"node:22-slim"}');
  const w = runner({ inspect: { 'myapp:2': labelled } });
  const u2 = await understand({ root, image: 'myapp:2', runner: w.r, profiles: [node], runId: 'n5b' });
  assert.equal(u2.finalBase, 'node:22-slim');
  assert.ok(w.calls.some(c => c.join(' ') === 'docker image inspect node:22-slim'));
  assert.ok(!calls.some(c => c[1] === 'build'));
  assert.ok(!fs.existsSync(path.join(root, '.cha', 'runs', 'n5', 'understand.json')));
});

test('cancel: an aborted Scan stops after the build, still removes its image, and says Cancelled', async () => {
  const root = project();
  const ac = new AbortController();
  const calls: string[][] = [];
  const inner = runner().r;
  const r = async (cmd: string, args: string[], o?: RunOptions): Promise<RunResult> => {
    calls.push([cmd, ...args]);
    if (args[0] === 'build') ac.abort();
    if (o?.signal?.aborted) return { code: 1, stdout: '', stderr: 'Cancelled', timedOut: false, truncated: false, notFound: false };
    return inner(cmd, args, o);
  };
  await assert.rejects(understand({ root, runner: r, profiles: [node], runId: 'c1', signal: ac.signal }), /Cancelled/);
  assert.ok(!calls.some(c => c[0] === 'syft'));
  assert.ok(calls.some(c => c.join(' ') === 'docker image rm -f cha-original:c1'));
});

test('two projects with the same layers share one scan', async () => {
  const a = fakeScanRunner(), b = fakeScanRunner();
  await understand({ root: project(), runner: a.r, profiles: [node], runId: 's1' });
  await understand({ root: project(), runner: b.r, profiles: [node], runId: 's2' });
  assert.ok(a.calls.some(c => c[0] === 'syft'));
  assert.ok(!b.calls.some(c => c[0] === 'syft' || c[0] === 'grype'));
});

test('a scan cancelled mid-way rejects with Cancelled', async () => {
  const ac = new AbortController();
  const { r } = runner();
  const calls: string[][] = [];
  const failing = async (cmd: string, args: string[], o?: RunOptions): Promise<RunResult> => {
    calls.push([cmd, ...args]);
    if (cmd === 'syft') { ac.abort(); return { code: 1, stdout: '', stderr: 'killed', timedOut: false, truncated: false, notFound: false }; }
    return r(cmd, args, o);
  };
  await assert.rejects(understand({ root: project(), runner: failing, profiles: [node], runId: 'c1', signal: ac.signal }), (e: Error) => e instanceof Cancelled && e.message === 'Cancelled.');
  assert.ok(calls.some(c => c.join(' ') === 'docker image rm -f cha-original:c1'), 'cleanup still ran');
});

function fakeScanRunner() { return runner(); }

test('an untrusted build context leaves out credential folders at any depth', async () => {
  const { writeBuildFile } = await import('./index');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-ctx-'));
  const f = writeBuildFile(path.join(root, 'w'), 'Dockerfile.x', 'FROM a\n', root, undefined, true);
  const ignore = fs.readFileSync(f + '.dockerignore', 'utf8').split('\n');
  for (const d of ['.docker', '.git', '.aws', '.ssh']) assert.ok(ignore.includes(d) && ignore.includes(`**/${d}`), d);
});
