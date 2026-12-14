import test from 'node:test';
import assert from 'node:assert/strict';
import { observe, compare, Behaviour, LOCKED_DOWN, PROBE_IMAGE } from './behavior';
import { RunResult } from '../docker/run';

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '', timedOut: false, truncated: false, notFound: false });
const fail = (stderr = 'x'): RunResult => ({ ...ok(), code: 1, stderr });

/** A scripted docker: container state + which ports answer + health status. */
function fakeDocker(state: { running: boolean; exitCode?: number; ports?: number[]; health?: number; runFails?: boolean }) {
  const calls: string[][] = [];
  const runner = async (cmd: string, args: string[]) => {
    calls.push(args);
    const a = args.join(' ');
    if (args[0] === 'network') return ok();
    if (args[0] === 'run' && args.includes(PROBE_IMAGE)) {
      const target = args[args.length - 1];
      if (args.includes('nc')) { const port = Number(args[args.length - 1]); return (state.ports ?? []).includes(port) ? ok() : fail(); }
      return state.health ? { ...ok(), stderr: `  HTTP/1.1 ${state.health} OK\n` } : fail(target);
    }
    if (args[0] === 'run') return state.runFails ? fail('cannot start') : ok('cid123\n');
    if (args[0] === 'inspect') return ok(`${state.running} ${state.exitCode ?? 0}`);
    if (args[0] === 'logs') return ok('listening on 3000\n');
    return ok();
  };
  return { calls, runner };
}

const ctx = { ports: [3000], healthPath: '/healthz', waitSeconds: 1, runId: 't' };

test('observe a healthy service: started, stayed up, port answers, health 200', async () => {
  const d = fakeDocker({ running: true, ports: [3000], health: 200 });
  const b = await observe('img', ctx, d.runner);
  assert.deepEqual([b.started, b.stayedUp, b.portsAnswering, b.healthStatus], [true, true, [3000], 200]);
  const run = d.calls.find(c => c[0] === 'run' && !c.includes(PROBE_IMAGE))!;
  for (const f of LOCKED_DOWN) assert.ok(run.includes(f), `locked down flag ${f}`);
  assert.ok(run.some(x => x.startsWith('--network=cha-')), 'internal network for services');
  assert.ok(d.calls.some(c => c[0] === 'rm'), 'container removed afterwards');
});

test('a job with no ports runs with no network and its exit code is recorded', async () => {
  const d = fakeDocker({ running: false, exitCode: 0 });
  const b = await observe('img', { ports: [], waitSeconds: 1, runId: 't' }, d.runner);
  assert.equal(b.exitCode, 0);
  assert.ok(d.calls.find(c => c[0] === 'run')!.includes('--network=none'));
});

test('an env file is passed through; nothing else from the host environment', async () => {
  const d = fakeDocker({ running: true, ports: [3000], health: 200 });
  await observe('img', { ...ctx, envFile: '/p/.env.example' }, d.runner);
  const run = d.calls.find(c => c[0] === 'run' && !c.includes(PROBE_IMAGE))!;
  assert.deepEqual(run.slice(run.indexOf('--env-file'), run.indexOf('--env-file') + 2), ['--env-file', '/p/.env.example']);
});

const B = (b: Partial<Behaviour>): Behaviour => ({ started: true, stayedUp: true, exitCode: null, portsAnswering: [], healthStatus: null, logsTail: '', lockedDown: true, ...b });

test('compare passes when the candidate does everything the original did', () => {
  assert.equal(compare(B({ portsAnswering: [3000], healthStatus: 200 }), B({ portsAnswering: [3000], healthStatus: 200 })).verdict, 'pass');
});

test('compare fails when a port stops answering or health changes class', () => {
  const o = B({ portsAnswering: [3000], healthStatus: 200 });
  assert.equal(compare(o, B({ portsAnswering: [], healthStatus: 200 })).verdict, 'fail');
  assert.equal(compare(o, B({ portsAnswering: [3000], healthStatus: 500 })).verdict, 'fail');
  assert.equal(compare(o, B({ stayedUp: false, exitCode: 1 })).verdict, 'fail');
});

test('compare never demands more than the original did', () => {
  assert.equal(compare(B({ portsAnswering: [], healthStatus: null }), B({ portsAnswering: [3000], healthStatus: 200 })).verdict, 'pass');
});

test('jobs compare by exit code', () => {
  assert.equal(compare(B({ stayedUp: false, exitCode: 0 }), B({ stayedUp: false, exitCode: 0 })).verdict, 'pass');
  assert.equal(compare(B({ stayedUp: false, exitCode: 0 }), B({ stayedUp: false, exitCode: 2 })).verdict, 'fail');
});

test('when the original does not start, the result is "behavior not verified", not pass or fail', () => {
  assert.equal(compare(B({ started: false }), B({})).verdict, 'not-verified');
});

test('an original that crashes cannot verify anything, even if the candidate crashes the same way', () => {
  const crashed = B({ stayedUp: false, exitCode: 1, portsAnswering: [] });
  assert.equal(compare(crashed, B({ stayedUp: false, exitCode: 1 })).verdict, 'not-verified');
  assert.equal(compare(B({ stayedUp: false, exitCode: 0 }), B({ stayedUp: false, exitCode: 0 })).verdict, 'pass', 'a job that exits 0 still compares');
});

test('a slow starter is watched until its port answers, then a short settle, not failed at a fixed window', async () => {
  let probes = 0;
  const d = fakeDocker({ running: true, ports: [], health: 200 });
  const runner = async (cmd: string, args: string[]) => {
    if (args.includes('nc') && ++probes >= 4) return ok();   // answers on the 4th probe
    return d.runner(cmd, args);
  };
  const t = Date.now();
  const b = await observe('img', { ports: [3000], waitSeconds: 30, pollMs: 1, settleMs: 50, runId: 't' }, runner);
  assert.deepEqual(b.portsAnswering, [3000]);
  assert.ok(b.readySeconds !== undefined && b.stayedUp);
  assert.ok(Date.now() - t < 5000, 'finished soon after the port answered, not after 30 s');
});

test('a candidate still running but not answering says so, with how long CHA waited', () => {
  const c = compare(B({ portsAnswering: [8000], readySeconds: 5 }), B({ portsAnswering: [], waitedSeconds: 120 }));
  assert.equal(c.verdict, 'fail');
  assert.match(c.notes.join(' '), /did not answer within 120 seconds.*kept running.*after 5 s/);
});

// ---- owner check, jobs, docker diff ----
function checkDocker(reply: { status: number; body: string }) {
  const calls: string[][] = [];
  const runner = async (_c: string, args: string[]) => {
    calls.push(args);
    if (args[0] === 'run' && args.includes(PROBE_IMAGE)) {
      if (args.includes('nc')) return ok();
      return { ...ok(reply.body), stderr: `  HTTP/1.1 ${reply.status} Created\n` };
    }
    if (args[0] === 'run') return ok('cid\n');
    if (args[0] === 'inspect') return ok('true 0');
    if (args[0] === 'logs') return ok('a\nb\n\nc\nd\ne\nf\n');
    if (args[0] === 'diff') return ok('C /app\nA /app/logs\nA /app/logs/x.log\nD /app/old\n');
    return ok();
  };
  return { calls, runner };
}
const post = { method: 'POST' as const, path: '/api/echo', body: '{"a":1}', contentType: 'application/json', expectStatus: 201, expectText: '"a":1' };

test('the owner check is sent from the probe; POST carries the body and content type', async () => {
  const d = checkDocker({ status: 201, body: '{"a":1}' });
  const b = await observe('img', { ports: [3000], waitSeconds: 1, pollMs: 1, settleMs: 1, runId: 't', check: post }, d.runner);
  assert.deepEqual(b.check, { status: 201, textFound: true, passed: true });
  const w = d.calls.find(c => c.includes('wget') && c.includes('--post-data'))!;
  assert.ok(w, 'wget with --post-data');
  assert.equal(w[w.indexOf('--post-data') + 1], '{"a":1}');
  assert.equal(w[w.indexOf('--header') + 1], 'Content-Type: application/json');
  assert.match(w.at(-1)!, /^http:\/\/cha-obs-\w+:3000\/api\/echo$/);
  for (const f of LOCKED_DOWN) assert.ok(w.slice(0, w.indexOf(PROBE_IMAGE)).includes(f), `probe locked down: ${f}`);
});

test('the owner check fails when the status or the text differs', async () => {
  const b = await observe('img', { ports: [3000], waitSeconds: 1, pollMs: 1, settleMs: 1, runId: 't', check: post }, checkDocker({ status: 201, body: 'nope' }).runner);
  assert.deepEqual(b.check, { status: 201, textFound: false, passed: false });
});

test('compare fails when the original passed the owner check and the candidate does not', () => {
  const passed = { status: 201, textFound: true, passed: true };
  const o = B({ portsAnswering: [3000], check: passed });
  assert.equal(compare(o, B({ portsAnswering: [3000], check: passed })).verdict, 'pass');
  const c = compare(o, B({ portsAnswering: [3000], check: { status: 500, textFound: false, passed: false } }));
  assert.equal(c.verdict, 'fail');
  assert.match(c.notes.join(' '), /owner's check.*500/i);
  assert.equal(compare(B({ portsAnswering: [3000], check: { status: 500, textFound: true, passed: false } }), B({ portsAnswering: [3000] })).verdict, 'pass', 'not demanded when the original failed it');
});

test('observe keeps the last 5 log lines and what the container wrote (docker diff, before rm)', async () => {
  const d = checkDocker({ status: 200, body: '' });
  const b = await observe('img', { ports: [3000], waitSeconds: 1, pollMs: 1, settleMs: 1, runId: 't' }, d.runner);
  assert.deepEqual(b.lastLines, ['b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(b.written, ['/app', '/app/logs', '/app/logs/x.log']);
  const i = d.calls.findIndex(c => c[0] === 'diff'), rm = d.calls.findIndex(c => c[0] === 'rm');
  assert.ok(i >= 0 && i < rm, 'diff before rm');
});

test('a job whose exit code differs fails, and the note shows its last output', () => {
  const c = compare(B({ stayedUp: false, exitCode: 0, lastLines: ['done'] }), B({ stayedUp: false, exitCode: 3, lastLines: ['boom'] }));
  assert.equal(c.verdict, 'fail');
  assert.match(c.notes.join(' '), /Exit code 3; the original exited with 0.*boom/);
});

test('a job with the same exit code passes; different last output is noted, not failed', () => {
  const c = compare(B({ stayedUp: false, exitCode: 0, lastLines: ['done 3 rows'] }), B({ stayedUp: false, exitCode: 0, lastLines: ['done 2 rows'] }));
  assert.equal(c.verdict, 'pass');
  assert.match(c.notes.join(' '), /last lines differ.*done 2 rows.*done 3 rows/i);
  assert.deepEqual(compare(B({ stayedUp: false, exitCode: 0, lastLines: ['x'] }), B({ stayedUp: false, exitCode: 0, lastLines: ['x'] })).notes, []);
});
