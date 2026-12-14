import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMaps, usedPackages } from './usage';
import { observe, LOCKED_DOWN, PROBE_IMAGE } from './behavior';
import { parseSyft } from '../understand/scan';
import { RunResult } from '../docker/run';

const MAPS = [
  '55d0c0a00000-55d0c0a20000 r--p 00000000 00:2f 1234      /usr/local/bin/node',
  '7f1c2a000000-7f1c2a022000 r--p 00000000 00:2f 5678      /usr/lib/x86_64-linux-gnu/libc.so.6',
  '7f1c2a100000-7f1c2a122000 r-xp 00000000 00:2f 5679      /usr/lib/x86_64-linux-gnu/libssl.so.3 (deleted)',
  '7f1c2a200000-7f1c2a222000 rw-p 00000000 00:00 0         [heap]',
  '7f1c2a300000-7f1c2a322000 rw-p 00000000 00:00 0 ',
  '7f1c2a400000-7f1c2a422000 r--p 00000000 00:2f 9999      /app/my file.node',
  '7f1c2a000000-7f1c2a022000 r--p 00000000 00:2f 5678      /usr/lib/x86_64-linux-gnu/libc.so.6',
].join('\n');

test('maps parsing: file paths only, once each, spaces kept, "(deleted)" dropped', () => {
  assert.deepEqual(parseMaps(MAPS), ['/usr/local/bin/node', '/usr/lib/x86_64-linux-gnu/libc.so.6', '/usr/lib/x86_64-linux-gnu/libssl.so.3', '/app/my file.node']);
});

test('used packages: a package is in use when any of its files was loaded; /lib and /usr/lib are the same place', () => {
  const pkgs = [
    { name: 'libc6', version: '2.36', type: 'deb', files: ['/lib/x86_64-linux-gnu/libc.so.6'] },
    { name: 'libssl3', version: '3.0', type: 'deb', files: ['/usr/lib/x86_64-linux-gnu/libssl.so.3'] },
    { name: 'curl', version: '7.88', type: 'deb', files: ['/usr/bin/curl'] },
    { name: 'express', version: '4', type: 'npm' },
  ];
  const used = usedPackages(parseMaps(MAPS), pkgs);
  assert.deepEqual([...used].sort(), ['libc6', 'libssl3']);
});

test('parseSyft keeps the file list of Debian packages', () => {
  const j = JSON.stringify({ artifacts: [
    { name: 'curl', version: '7.88', type: 'deb', metadata: { files: [{ path: '/usr/bin/curl' }, { path: '/usr/share/doc/curl/copyright' }] } },
    { name: 'express', version: '4', type: 'npm', metadata: {} },
  ] });
  const p = parseSyft(j).packages;
  assert.deepEqual(p[0].files, ['/usr/bin/curl', '/usr/share/doc/curl/copyright']);
  assert.equal(p[1].files, undefined);
});

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '', timedOut: false, truncated: false, notFound: false });

test('observe with collectUsage: a probe sharing the PID namespace reads the maps; only SYS_PTRACE is added', async () => {
  const calls: string[][] = [];
  const runner = async (_cmd: string, args: string[]) => {
    calls.push(args);
    if (args[0] === 'run' && args.some(a => a.startsWith('--pid='))) return ok(MAPS);
    if (args[0] === 'run' && args.includes(PROBE_IMAGE)) return ok();
    if (args[0] === 'run') return ok('cid\n');
    if (args[0] === 'inspect') return ok('true 0');
    return ok();
  };
  const b = await observe('img', { ports: [3000], waitSeconds: 1, pollMs: 1, settleMs: 1, runId: 't', collectUsage: true }, runner);
  assert.ok(b.loaded?.includes('/usr/lib/x86_64-linux-gnu/libc.so.6'));
  const probe = calls.find(c => c.some(a => a.startsWith('--pid=')))!;
  assert.ok(probe.some(a => /^--pid=container:cha-obs-/.test(a)));
  for (const f of LOCKED_DOWN) assert.ok(probe.includes(f), `locked down flag ${f}`);
  assert.equal(probe[probe.indexOf('--cap-add') + 1], 'SYS_PTRACE');
  assert.equal(probe.filter(a => a === '--cap-add').length, 1);
  assert.ok(probe.includes('--network=none'));
});

test('observe without collectUsage runs no usage probe', async () => {
  const calls: string[][] = [];
  const runner = async (_cmd: string, args: string[]) => { calls.push(args); return args[0] === 'inspect' ? ok('true 0') : ok(); };
  const b = await observe('img', { ports: [], waitSeconds: 0, runId: 't' }, runner);
  assert.equal(b.loaded, undefined);
  assert.ok(!calls.some(c => c.some(a => a.startsWith('--pid='))));
});
