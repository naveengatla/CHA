import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseSyft, parseGrype, weightedRisk, scanImage, classifyFindings, pruneScanCache, SYFT_IMAGE, GRYPE_IMAGE } from './scan';
import { RunResult, RunOptions } from '../docker/run';

const syftJson = JSON.stringify({
  artifacts: [
    { name: 'openssl', version: '3.0.15-1', type: 'deb', purl: 'pkg:deb/debian/openssl@3.0.15-1', extra: 'ignored' },
    { name: 'express', version: '4.21.0', type: 'npm', purl: 'pkg:npm/express@4.21.0' },
  ],
  distro: { id: 'debian', versionID: '12' },
});
const grypeJson = JSON.stringify({
  matches: [
    { vulnerability: { id: 'CVE-2024-1', severity: 'High', fix: { versions: ['3.0.16-1'], state: 'fixed' } }, artifact: { name: 'openssl', version: '3.0.15-1', type: 'deb' } },
    { vulnerability: { id: 'GHSA-x', severity: 'Medium', fix: { versions: [], state: 'not-fixed' } }, artifact: { name: 'express', version: '4.21.0', type: 'npm' } },
  ],
});

test('parseSyft keeps name/version/type/purl and the distro', () => {
  const s = parseSyft(syftJson);
  assert.deepEqual(s.packages[0], { name: 'openssl', version: '3.0.15-1', type: 'deb', purl: 'pkg:deb/debian/openssl@3.0.15-1' });
  assert.deepEqual(s.distro, { id: 'debian', version: '12' });
});

test('parseGrype normalises severity and fix versions, and tags OS vs app findings', () => {
  const f = parseGrype(grypeJson);
  assert.deepEqual(f[0], { id: 'CVE-2024-1', severity: 'high', pkg: 'openssl', version: '3.0.15-1', type: 'deb', fixedIn: ['3.0.16-1'], layer: 'os', paths: [] });
  assert.equal(f[1].layer, 'app');
  assert.deepEqual(f[1].fixedIn, []);
});

test('parseGrype keeps package file paths', () => {
  const j = JSON.stringify({ matches: [{ vulnerability: { id: 'A', severity: 'High' }, artifact: { name: 'cross-spawn', version: '7', type: 'npm', locations: [{ path: '/usr/local/lib/node_modules/npm/node_modules/cross-spawn/package.json' }] } }] });
  assert.deepEqual(parseGrype(j)[0].paths, ['/usr/local/lib/node_modules/npm/node_modules/cross-spawn/package.json']);
});

test('classifyFindings: app packages only inside the app folders; runtime-bundled packages belong to the image', () => {
  const mk = (type: string, p: string) => ({ id: 'X', severity: 'high' as const, pkg: 'p', version: '1', type, fixedIn: [], layer: 'app' as const, paths: [p] });
  const out = classifyFindings([
    mk('npm', '/usr/local/lib/node_modules/npm/node_modules/a/package.json'),
    mk('npm', '/app/node_modules/express/package.json'),
    mk('deb', '/var/lib/dpkg/status'),
    mk('python', '/usr/local/lib/python3.12/site-packages/pip-24.dist-info/METADATA'),
  ], ['/app']);
  assert.deepEqual(out.map(f => f.layer), ['os', 'app', 'os', 'os']);
});

test('with no layer data and no app folder, findings belong to the image (Kubeflow base packages are not "your dependencies")', () => {
  const f = { id: 'X', severity: 'high' as const, pkg: 'openssl', version: '3', type: 'binary', fixedIn: [], layer: 'app' as const, paths: ['/opt/conda/bin/openssl'] };
  assert.equal(classifyFindings([f], [])[0].layer, 'os');
});

test('parsers reject output that is not scanner JSON with a plain message', () => {
  assert.throws(() => parseSyft('not json'), /Syft output/);
  assert.throws(() => parseGrype('{"nope":1}'), /Grype output/);
});

test('weightedRisk weights by severity', () => {
  assert.equal(weightedRisk(parseGrype(grypeJson)), 5 + 2);
});

type Call = { cmd: string; args: string[] };
function fakeRunner(localScanners: boolean) {
  const calls: Call[] = [];
  const runner = async (cmd: string, args: string[], _o?: RunOptions): Promise<RunResult> => {
    calls.push({ cmd, args });
    const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '', timedOut: false, truncated: false, notFound: false });
    if ((cmd === 'syft' || cmd === 'grype') && !localScanners) return { ...ok(), code: -1, notFound: true };
    if (cmd === 'syft' || args.includes(SYFT_IMAGE)) return ok(syftJson);
    if (cmd === 'grype' || args.includes(GRYPE_IMAGE)) return ok(grypeJson);
    return ok();
  };
  return { calls, runner };
}

test('scanImage uses local syft and grype when installed', async () => {
  const { calls, runner } = fakeRunner(true);
  const r = await scanImage('myapp:dev', { runner, workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cha-scan-')) });
  assert.equal(r.scanner, 'local');
  assert.equal(r.packages.length, 2);
  assert.equal(r.findings.length, 2);
  assert.deepEqual(calls.map(c => c.cmd), ['syft', 'grype']);
});

test('scanImage falls back to pinned scanner containers on a saved tar, never mounting the docker socket', async () => {
  const { calls, runner } = fakeRunner(false);
  const r = await scanImage('myapp:dev', { runner, workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cha scan with spaces ')) });
  assert.equal(r.scanner, 'container');
  assert.ok(calls.some(c => c.cmd === 'docker' && c.args[0] === 'image' && c.args[1] === 'save'));
  const dockerRuns = calls.filter(c => c.cmd === 'docker' && c.args[0] === 'run');
  assert.equal(dockerRuns.length, 2);
  for (const c of dockerRuns) assert.ok(!c.args.join(' ').includes('docker.sock'));
  assert.ok(dockerRuns[0].args.includes('--network=none'), 'syft runs offline');
});

test('scanImage reuses a recent result for the same image ID instead of scanning again', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-cache-'));
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cha-scan-'));
  const first = fakeRunner(true);
  await scanImage('a:1', { runner: first.runner, workDir: tmp(), cache: { dir: cacheDir, key: 'sha256:abc' } });
  const second = fakeRunner(true);
  const r = await scanImage('a:2', { runner: second.runner, workDir: tmp(), cache: { dir: cacheDir, key: 'sha256:abc' } });
  assert.equal(second.calls.length, 0);
  assert.equal(r.findings.length, 2);
  const third = fakeRunner(true);   // a different image is scanned
  await scanImage('b:1', { runner: third.runner, workDir: tmp(), cache: { dir: cacheDir, key: 'sha256:def' } });
  assert.equal(third.calls.length, 2);
  const f = path.join(cacheDir, 'sha256-abc.json');   // older than a day: the vulnerability data may have changed
  fs.utimesSync(f, new Date(Date.now() - 2 * 86_400_000), new Date(Date.now() - 2 * 86_400_000));
  const fourth = fakeRunner(true);
  await scanImage('a:3', { runner: fourth.runner, workDir: tmp(), cache: { dir: cacheDir, key: 'sha256:abc' } });
  assert.equal(fourth.calls.length, 2);
});

test('pruneScanCache drops entries past the age cap, then the oldest until under the size cap; never the run key, markers, folders or files outside', () => {
  const DAY = 86_400_000, home = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-home-')), dir = path.join(home, 'scan-cache');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  const put = (f: string, days: number, bytes = 300) => {
    fs.writeFileSync(f, 'x'.repeat(bytes));
    const t = new Date(Date.now() - days * DAY);
    fs.utimesSync(f, t, t);
  };
  for (const [f, days] of [['old.json', 40], ['old.sbom.json', 40], ['a.json', 3], ['b.json', 2], ['c.sbom.json', 1], ['run-key', 50], ['grype-db-checked-local', 50], ['sub/x.json', 50]] as const) put(path.join(dir, f), days);
  put(path.join(home, 'run-key'), 50);
  put(path.join(home, 'other.json'), 50);
  pruneScanCache(dir, { maxAgeMs: 30 * DAY, maxBytes: 700 });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['b.json', 'c.sbom.json', 'grype-db-checked-local', 'run-key', 'sub']);
  assert.ok(fs.existsSync(path.join(dir, 'sub', 'x.json')));
  assert.deepEqual(fs.readdirSync(home).sort(), ['other.json', 'run-key', 'scan-cache']);
  pruneScanCache(path.join(home, 'missing'));   // no cache yet: nothing to do
});

test('a scan prunes the cache after it writes its entry; the run key next to the cache stays', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-home-')), dir = path.join(home, 'scan-cache');
  fs.mkdirSync(dir);
  const old = new Date(Date.now() - 40 * 86_400_000);
  for (const f of [path.join(dir, 'stale.json'), path.join(home, 'run-key')]) { fs.writeFileSync(f, 'x'); fs.utimesSync(f, old, old); }
  await scanImage('a:1', { runner: fakeRunner(true).runner, workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cha-scan-')), cache: { dir, key: 'sha256:new' } });
  assert.ok(!fs.existsSync(path.join(dir, 'stale.json')) && fs.existsSync(path.join(dir, 'sha256-new.json')));
  assert.ok(fs.existsSync(path.join(home, 'run-key')));
});

test('a scan reused from the cache still leaves its SBOM in the work folder', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-cache-'));
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cha-scan-'));
  const w1 = tmp(), w2 = tmp();
  await scanImage('a:1', { runner: fakeRunner(true).runner, workDir: w1, cache: { dir: cacheDir, key: 'sha256:sb' } });
  const second = fakeRunner(true);
  await scanImage('a:2', { runner: second.runner, workDir: w2, cache: { dir: cacheDir, key: 'sha256:sb' } });
  assert.equal(second.calls.length, 0);
  assert.equal(fs.readFileSync(path.join(w2, 'sbom.json'), 'utf8'), fs.readFileSync(path.join(w1, 'sbom.json'), 'utf8'));
});

test('a failed SBOM copy into the cache never fails the scan', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-cache-'));
  fs.mkdirSync(path.join(cacheDir, 'sha256-sbx.sbom.json'));   // a folder where the file should go: the copy throws
  const r = await scanImage('a:1', { runner: fakeRunner(true).runner, workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cha-scan-')), cache: { dir: cacheDir, key: 'sha256:sbx' } });
  assert.ok(r.findings);
});

test('scans run one at a time: parallel requests never share the vulnerability database at once', async () => {
  let running = 0, most = 0;
  const runner = async (cmd: string, args: string[]): Promise<RunResult> => {
    running++; most = Math.max(most, running);
    await new Promise(r => setTimeout(r, 20));
    running--;
    return { code: 0, stdout: cmd === 'syft' ? syftJson : grypeJson, stderr: '', timedOut: false, truncated: false, notFound: false };
  };
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cha-scan-'));
  await Promise.all([scanImage('a', { runner, workDir: tmp() }), scanImage('b', { runner, workDir: tmp() }), scanImage('c', { runner, workDir: tmp() })]);
  assert.equal(most, 1);
});

test('a scanner failure with no error text still says what happened', async () => {
  const runner = async (cmd: string): Promise<RunResult> => ({ code: cmd === 'grype' ? 1 : 0, stdout: cmd === 'syft' ? syftJson : '', stderr: '', timedOut: false, truncated: false, notFound: false });
  await assert.rejects(scanImage('a', { runner, workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cha-scan-')) }), /Grype failed: exit code 1/);
});

test('a language package in a layer the Dockerfile added is an app dependency, wherever it lives', () => {
  const pk = [{ name: 'torch', version: '2.5.1', type: 'python', layers: ['L3'] }, { name: 'npm', version: '10', type: 'npm', layers: ['L1'] }, { name: 'zlib', version: '1', type: 'deb', layers: ['L3'] }];
  const f = (pkg: string, version: string, type: string) => ({ id: 'X', severity: 'high' as const, pkg, version, type, fixedIn: [], layer: 'app' as const, paths: ['/usr/local/lib/python3.11/site-packages/x'] });
  const out = classifyFindings([f('torch', '2.5.1', 'python'), f('npm', '10', 'npm'), f('zlib', '1', 'deb')], ['/app'], { packages: pk, baseLayers: ['L1', 'L2'] });
  assert.deepEqual(out.map(x => x.layer), ['app', 'os', 'os']);
});

test('parseSyft keeps the layers each package was found in', () => {
  const j = JSON.stringify({ artifacts: [{ name: 'torch', version: '2', type: 'python', locations: [{ path: '/x', layerID: 'sha256:L3' }] }] });
  assert.deepEqual(parseSyft(j).packages[0].layers, ['sha256:L3']);
});

test('grype skips the DB update when it was checked in the last day', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-cache-'));
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cha-scan-'));
  const envs: (Record<string, string> | undefined)[] = [];
  const runner = async (cmd: string, _a: string[], o?: RunOptions): Promise<RunResult> => {
    if (cmd === 'grype') envs.push(o?.env);
    return { code: 0, stdout: cmd === 'syft' ? syftJson : grypeJson, stderr: '', timedOut: false, truncated: false, notFound: false };
  };
  const marker = path.join(dir, 'grype-db-checked-local');
  await scanImage('a:1', { runner, workDir: tmp(), cache: { dir, key: 'k1' } });
  assert.equal(envs[0]?.GRYPE_DB_AUTO_UPDATE, undefined);
  assert.ok(fs.existsSync(marker), 'marker written after success');
  await scanImage('a:2', { runner, workDir: tmp(), cache: { dir, key: 'k2' } });
  assert.equal(envs[1]?.GRYPE_DB_AUTO_UPDATE, 'false');
  const old = new Date(Date.now() - 2 * 86_400_000);
  fs.utimesSync(marker, old, old);
  await scanImage('a:3', { runner, workDir: tmp(), cache: { dir, key: 'k3' } });
  assert.equal(envs[2]?.GRYPE_DB_AUTO_UPDATE, undefined);
});

test('a run that skipped the DB check does not renew the marker', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-cache-'));
  const marker = path.join(dir, 'grype-db-checked-local');
  fs.writeFileSync(marker, 'x');
  const t = new Date(Date.now() - 3_600_000);
  fs.utimesSync(marker, t, t);
  const runner = async (cmd: string): Promise<RunResult> => ({ code: 0, stdout: cmd === 'syft' ? syftJson : grypeJson, stderr: '', timedOut: false, truncated: false, notFound: false });
  await scanImage('a:1', { runner, workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cha-scan-')), cache: { dir, key: 'k' } });
  assert.equal(Math.round(fs.statSync(marker).mtimeMs), Math.round(t.getTime()));
});

test('grype failing with updates skipped retries once with updates on', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-cache-'));
  const marker = path.join(dir, 'grype-db-checked-local');
  fs.writeFileSync(marker, 'x');
  const envs: (string | undefined)[] = [];
  const runner = async (cmd: string, _a: string[], o?: RunOptions): Promise<RunResult> => {
    const base = { stderr: '', timedOut: false, truncated: false, notFound: false };
    if (cmd === 'syft') return { ...base, code: 0, stdout: syftJson };
    envs.push(o?.env?.GRYPE_DB_AUTO_UPDATE);
    return envs.length === 1 ? { ...base, code: 1, stdout: '', stderr: 'no database' } : { ...base, code: 0, stdout: grypeJson };
  };
  const r = await scanImage('a:1', { runner, workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cha-scan-')), cache: { dir, key: 'k' } });
  assert.deepEqual(envs, ['false', undefined]);
  assert.equal(r.findings.length, 2);
  assert.ok(fs.statSync(marker).mtimeMs > Date.now() - 60_000, 'marker renewed after the real check');
});

test('a Grype stuck on its database update: the container is removed and the scan runs again with the database already here', async () => {
  const calls: string[][] = [];
  let greps = 0;
  const runner = async (cmd: string, a: string[]): Promise<RunResult> => {
    const ok = { code: 0, stdout: '', stderr: '', timedOut: false, truncated: false, notFound: false };
    if (cmd === 'syft') return { ...ok, code: -1, notFound: true };
    calls.push(a);
    if (a.some(x => x.startsWith('sbom:'))) return ++greps === 1 ? { ...ok, code: 1, timedOut: true } : { ...ok, stdout: grypeJson };
    return a.some(x => x.startsWith('docker-archive:')) ? { ...ok, stdout: syftJson } : ok;
  };
  const r = await scanImage('a:1', { runner, workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cha-scan-')) });
  assert.equal(r.findings.length, 2);
  const grype = calls.filter(a => a.some(x => x.startsWith('sbom:')));
  assert.deepEqual(grype.map(a => a.includes('GRYPE_DB_AUTO_UPDATE=false')), [false, true]);
  assert.deepEqual(calls.filter(a => a[0] === 'rm'), [['rm', '-f', grype[0][grype[0].indexOf('--name') + 1]]]);
});
