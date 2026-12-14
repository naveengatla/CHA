import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, dockerAvailable, RunResult } from './run';

const node = process.execPath;

test('run passes arguments with spaces untouched and honours a cwd with spaces', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cha my project '));
  const r = await run(node, ['-e', 'console.log(process.cwd() + "|" + process.argv[1])', 'C:\\My Projects\\app'], { cwd: dir });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), `${fs.realpathSync(dir)}|C:\\My Projects\\app`);
});

test('run does not pass unlisted environment variables to the child', async () => {
  process.env.CHA_TEST_SECRET = 'leak';
  const r = await run(node, ['-e', 'console.log(process.env.CHA_TEST_SECRET ?? "absent")']);
  delete process.env.CHA_TEST_SECRET;
  assert.equal(r.stdout.trim(), 'absent');
});

test('run kills a command that exceeds its timeout', async () => {
  const r = await run(node, ['-e', 'setTimeout(()=>{}, 10000)'], { timeoutMs: 300 });
  assert.equal(r.timedOut, true);
  assert.notEqual(r.code, 0);
});

test('run caps captured output and marks it truncated', async () => {
  const r = await run(node, ['-e', 'process.stdout.write("x".repeat(100000))'], { maxBytes: 1000 });
  assert.equal(r.truncated, true);
  assert.ok(r.stdout.length <= 1000);
});

test('run reports a missing command as code -1 with notFound, not a throw', async () => {
  const r = await run('cha-no-such-command-xyz', []);
  assert.equal(r.code, -1);
  assert.equal(r.notFound, true);
});

const fake = (r: Partial<RunResult>) => async () => ({ code: 0, stdout: '', stderr: '', timedOut: false, truncated: false, notFound: false, ...r });

test('reports docker unavailable plainly when docker is not installed', async () => {
  const a = await dockerAvailable(fake({ code: -1, notFound: true }));
  assert.equal(a.ok, false);
  assert.match(a.message!, /Docker is not installed/);
});

test('reports docker not running plainly when the daemon is down', async () => {
  const a = await dockerAvailable(fake({ code: 1, stderr: 'failed to connect to the docker API' }));
  assert.equal(a.ok, false);
  assert.match(a.message!, /not running.*Start Docker/);
});

test('reports the server version when docker is up', async () => {
  const a = await dockerAvailable(fake({ stdout: '29.1.0\n' }));
  assert.deepEqual(a, { ok: true, version: '29.1.0' });
});
