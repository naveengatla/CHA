'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { TOOLS, callTool } = require('./tools.cjs');

const core = {
  understand: async (o) => ({ seen: o }),
  summarizeUnderstand: (u) => 'SUMMARY ' + u.seen.root,
  readProject: (o) => ({ dockerfileText: 'FROM x', dockerfile: {}, profile: null, user: 'root', root: o.root, dockerfilePath: path.join(o.root, o.dockerfile || 'Dockerfile') }),
  fast: async (i, s) => ({ proposed: 'FROM y\n', changes: [], extraFiles: {}, settings: s }),
  formatFast: (r) => 'FAST ' + r.proposed.trim() + ' quick=' + r.settings.quick,
  summarizeThorough: require('@cha/core').summarizeThorough,
  isDockerfile: require('@cha/core').isDockerfile,
  fastInput: require('@cha/core').fastInput,
  hideSecrets: require('@cha/core').hideSecrets,
};

test('lists the tools; all but cha_guidance require a folder', () => {
  assert.deepEqual(TOOLS.map(t => t.name), ['cha_guidance', 'cha_quick_harden', 'cha_deep_harden', 'cha_lookup_image']);
  for (const t of TOOLS.slice(1, 3)) assert.deepEqual(t.inputSchema.required, ['folder']);
  assert.deepEqual(TOOLS[3].inputSchema.required, ['ref']);
});

test('cha_lookup_image returns the lookup as JSON text; a missing ref is rejected', async () => {
  let got;
  const r = await callTool({ ...core, lookupImage: async (ref) => { got = ref; return { exists: true, digest: 'sha256:d', tags: ['22'] }; } }, 'cha_lookup_image', { ref: 'node:22' });
  assert.equal(got, 'node:22');
  assert.deepEqual(JSON.parse(r.text), { exists: true, digest: 'sha256:d', tags: ['22'] });
  assert.equal((await callTool(core, 'cha_lookup_image', {})).result, 'REJECTED');
});

test('cha_guidance returns the knowledge for a folder or a stack', async () => {
  let got;
  const r = await callTool({ ...core, guidance: (o) => { got = o; return 'GUIDE'; } }, 'cha_guidance', { stack: 'python' });
  assert.deepEqual([r.result, r.text, got], ['OK', 'GUIDE', { root: undefined, stack: 'python' }]);
  assert.equal((await callTool(core, 'cha_guidance', {})).result, 'REJECTED');
});

test('cha_quick_harden checks a draft passed as dockerfileText (no file needed)', async () => {
  let got;
  await callTool({ ...core, readProject: (o) => { got = o; return core.readProject(o); } }, 'cha_quick_harden', { folder: '/p', dockerfileText: 'FROM node:22\n' });
  assert.equal(got.text, 'FROM node:22\n');
});

test('cha_quick_harden looks for .dockerignore next to the Dockerfile', async () => {
  let got;
  const fast = async (i) => { got = i; return { proposed: 'FROM y\n', changes: [], extraFiles: {} }; };
  await callTool({ ...core, fast }, 'cha_quick_harden', { folder: path.join('/p'), dockerfile: 'sub/Dockerfile' });
  assert.deepEqual([got.root, got.dockerfileName], [path.join('/p', 'sub'), 'Dockerfile']);
});

test('cha_quick_harden returns the proposal text, forces quick mode and never writes files', async () => {
  const r = await callTool(core, 'cha_quick_harden', { folder: '/p' });
  assert.equal(r.text, 'FAST FROM y quick=true');
});

test('a core error becomes a REJECTED result with the plain message', async () => {
  const r = await callTool({ ...core, thorough: async () => { throw new Error('Docker is not running.'); } }, 'cha_deep_harden', { folder: '/p' });
  assert.deepEqual([r.result, r.text], ['REJECTED', 'Docker is not running.']);
});

test('unknown tool is rejected', async () => {
  assert.equal((await callTool(core, 'bogus', {})).code, 'UNKNOWN_TOOL');
});

test('cha_deep_harden returns the recommendation, candidate outcomes and report path', async () => {
  let got;
  const c = { ...core, thorough: async (o) => { got = o; return { message: 'Recommended: the "slim" candidate.', workDir: '/p/.cha/runs/1', winner: { name: 'slim', proposed: 'FROM s\n', sizeBytes: 50_000_000, findings: [], user: 'app' }, behaviorVerified: true, notes: [],
    original: { sizeBytes: 500_000_000, findings: [{ id: "C1", severity: "critical" }] }, understand: { image: { user: 'root' }, findings: { os: [], app: [] } }, candidates: [{ name: 'minimal', accepted: false, rejectedBecause: 'did not build' }, { name: 'slim', accepted: true }] }; } };
  const r = await callTool(c, 'cha_deep_harden', { folder: '/p', healthPath: '/healthz', dhi: true, distroless: false });
  assert.equal(got.healthPath, '/healthz');
  assert.deepEqual(got.settings, { preferDistroless: false, tryAll: false, dhi: true });
  assert.match(r.text, /Recommended: the "slim"[\s\S]*Size: 500 MB → 50 MB[\s\S]*Critical\/high: 1\/0 → 0\/0[\s\S]*Runs as: root → app[\s\S]*minimal: did not build[\s\S]*report\.md[\s\S]*FROM s/);
});

test('cha_deep_harden passes the owner context through; the schema describes it', async () => {
  let got;
  const context = { needsShell: true, check: { method: 'POST', path: '/echo', body: 'hi', expectStatus: 200, expectText: 'hi' } };
  await callTool({ ...core, thorough: async (o) => { got = o; throw new Error('stop'); } }, 'cha_deep_harden', { folder: '/p', context });
  assert.deepEqual(got.context, context);
  const schema = TOOLS.find(t => t.name === 'cha_deep_harden').inputSchema.properties.context;
  assert.equal(schema.type, 'object');
  assert.deepEqual(schema.properties.check.properties.method.enum, ['GET', 'POST', 'PUT']);
});

test('cha_deep_harden with dockerfileText tests only that Dockerfile as quick-harden', async () => {
  let got;
  await callTool({ ...core, thorough: async (o) => { got = o; throw new Error('stop'); } }, 'cha_deep_harden', { folder: '/p', dockerfileText: 'FROM s\n' });
  assert.deepEqual(got.only, { name: 'quick-harden', proposed: 'FROM s\n', changes: [], extraFiles: {}, untrusted: true });
  assert.ok(TOOLS.find(t => t.name === 'cha_deep_harden').inputSchema.properties.dockerfileText);
});

test('cha_deep_harden passes CHA_CLEANUP_KEEP as the cleanup keep list; missing or invalid means no automatic cleanup', async () => {
  const keepFor = async (env) => {
    if (env === undefined) delete process.env.CHA_CLEANUP_KEEP; else process.env.CHA_CLEANUP_KEEP = env;
    let got;
    await callTool({ ...core, thorough: async (o) => { got = o; throw new Error('stop'); } }, 'cha_deep_harden', { folder: '/p' });
    return got.cleanupKeep;
  };
  try {
    assert.equal(await keepFor(undefined), undefined);
    assert.deepEqual(await keepFor('["cha-candidate:mine"]'), ['cha-candidate:mine']);
    assert.deepEqual(await keepFor('[]'), []);
    for (const bad of ['', '{', '"x"', '[1]', '{"a":1}']) assert.equal(await keepFor(bad), undefined, bad);
  } finally { delete process.env.CHA_CLEANUP_KEEP; }
});

// the Dockerfile path stays inside the folder, and Quick never echoes a file that is not a Dockerfile.
const fs = require('node:fs');
const os = require('node:os');
// The real file read; Quick's proposal echoes the text it read, as formatFast does (no registry lookups here).
const real = { ...require('@cha/core'), fast: async (i) => ({ proposed: i.dockerfileText, changes: [], extraFiles: {} }), formatFast: (r) => r.proposed };
function victim() {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-m1-'));
  fs.mkdirSync(path.join(top, 'proj'));
  fs.mkdirSync(path.join(top, 'victim'));
  fs.writeFileSync(path.join(top, 'proj', 'Dockerfile'), 'FROM node:22\nCMD ["node","s.js"]\n');
  fs.writeFileSync(path.join(top, 'victim', 'q.sql'), 'FROM users SELECT 1;\n-- SECRET_TOKEN_123\n');
  fs.writeFileSync(path.join(top, 'victim', 'Dockerfile'), 'FROM node:22\n# SECRET_TOKEN_123\n');
  fs.writeFileSync(path.join(top, 'proj', 'notes.txt'), 'FROM here on\nSECRET_TOKEN_123\n');
  return top;
}

test('a Dockerfile path that leaves the folder is refused (.. or absolute)', async () => {
  const top = victim(), folder = path.join(top, 'proj');
  for (const dockerfile of ['../victim/q.sql', '../victim/Dockerfile', path.join(top, 'victim', 'Dockerfile'), 'sub/../../victim/Dockerfile']) {
    for (const tool of ['cha_quick_harden', 'cha_deep_harden']) {
      let called = false;
      const r = await callTool({ ...real, thorough: async () => { called = true; throw new Error('stop'); } }, tool, { folder, dockerfile });
      assert.equal(r.result, 'REJECTED', `${tool} ${dockerfile}`);
      assert.doesNotMatch(r.text, /SECRET_TOKEN_123/);
      assert.ok(!called, 'Deep never starts');
    }
  }
});

test('Quick never echoes a file whose name is not a Dockerfile name', async () => {
  const top = victim(), folder = path.join(top, 'proj');
  const r = await callTool(real, 'cha_quick_harden', { folder, dockerfile: 'notes.txt' });
  assert.equal(r.result, 'REJECTED');
  assert.doesNotMatch(r.text, /SECRET_TOKEN_123/);
  for (const ok of ['Dockerfile', 'web.Dockerfile', 'Dockerfile.prod', 'Containerfile']) {
    fs.writeFileSync(path.join(folder, ok), 'FROM node:22\n');
    assert.equal((await callTool(real, 'cha_quick_harden', { folder, dockerfile: ok })).result, 'OK', ok);
  }
  assert.equal((await callTool(real, 'cha_quick_harden', { folder, dockerfile: 'notes.txt', dockerfileText: 'FROM node:22\n' })).result, 'OK', 'a draft is checked, the file is not read');
});

test('a symlink inside the folder that points outside is refused', async (t) => {
  const top = victim(), folder = path.join(top, 'proj');
  try { fs.symlinkSync(path.join(top, 'victim', 'Dockerfile'), path.join(folder, 'Dockerfile.link')); } catch { t.skip('no symlink permission here'); return; }
  const r = await callTool(real, 'cha_quick_harden', { folder, dockerfile: 'Dockerfile.link' });
  assert.equal(r.result, 'REJECTED');
  assert.doesNotMatch(r.text, /SECRET_TOKEN_123/);
});

test('Quick hides secret values in its answer and says so; an empty or huge draft is refused by both tools', async () => {
  const real = require('@cha/core');
  const r = await callTool({ ...real, fast: async () => ({ proposed: 'FROM y\nENV API_TOKEN=s3cr3t\n', changes: [{ rule: 'x', title: 't', reason: 'r', applied: true }], extraFiles: {} }) }, 'cha_quick_harden', { folder: path.resolve('/p'), dockerfileText: 'FROM y\n' });
  assert.equal(r.result, 'OK', r.text);
  assert.match(r.text, /API_TOKEN=\*\*\*/);
  assert.match(r.text, /Do not copy \*\*\*/);
  assert.doesNotMatch(r.text, /s3cr3t/);
  for (const tool of ['cha_quick_harden', 'cha_deep_harden']) for (const [text, why] of [['', /empty/], ['FROM x\n'.repeat(50_000), /256 KB/]])
    assert.match((await callTool({ ...core, thorough: () => assert.fail('started') }, tool, { folder: '/p', dockerfileText: text })).text, why);
});

test('a Deep run longer than the wait answers "still running"; the same call joins it, another call does not', async () => {
  let started = 0, finish;
  const c = { ...core, summarizeThorough: () => 'REPORT', thorough: o => { started++; o.progress('Scanning'); return new Promise(r => { finish = r; }); } };
  const go = (args, ms = 5) => callTool(c, 'cha_deep_harden', args, undefined, undefined, ms);
  assert.match((await go({ folder: '/p', healthPath: '/h' })).text, /still running \(now: Scanning\)/);
  const again = go({ healthPath: '/h', folder: '/p' }, 5000);
  finish({ winner: null });
  assert.equal((await again).text, 'REPORT');
  assert.equal(started, 1);
  await go({ folder: '/p', healthPath: '/h' });
  assert.equal(started, 2, 'an answered run is forgotten');
  finish({ winner: null });
});

test('cancelling one of two callers of the same Deep run leaves it running; cancelling the last one stops it', async () => {
  let runSignal, finish;
  const c = { ...core, summarizeThorough: () => 'REPORT', thorough: o => { runSignal = o.signal; return new Promise(r => { finish = r; }); } };
  const a = new AbortController(), b = new AbortController();
  const go = ac => callTool(c, 'cha_deep_harden', { folder: '/two' }, undefined, ac.signal, 5000);
  const calls = [go(a), go(b)];
  a.abort();
  assert.equal(runSignal.aborted, false);
  b.abort();
  assert.equal(runSignal.aborted, true);
  finish({ winner: null });
  await Promise.all(calls);
});
