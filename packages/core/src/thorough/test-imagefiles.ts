import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { inspectFiles } from './imagefiles';
import { RunResult } from '../docker/run';

function header(name: string, o: { mode?: number; size?: number; type?: string } = {}): Buffer {
  const b = Buffer.alloc(512);
  b.write(name, 0, 100);
  b.write((o.mode ?? 0o644).toString(8).padStart(7, '0') + '\0', 100);
  b.write((o.size ?? 0).toString(8).padStart(11, '0') + '\0', 124);
  b.write(o.type ?? '0', 156);
  b.write('ustar\u000000', 257);
  return b;
}
const pad = (n: number) => Buffer.alloc((512 - (n % 512)) % 512);
const file = (name: string, data: string, mode = 0o644) => [header(name, { mode, size: data.length }), Buffer.from(data), pad(data.length)];
function pax(name: string): Buffer[] {
  // A PAX record's length counts its own digits.
  const rec = (k: string, v: string) => { const body = ` ${k}=${v}\n`; let n = body.length + 1; while (String(n).length + body.length !== n) n = String(n).length + body.length; return `${n}${body}`; };
  const data = rec('path', name);
  return [header('PaxHeaders/x', { type: 'x', size: data.length }), Buffer.from(data), pad(data.length)];
}

/** A tar stream: small entries, one 210 MB file streamed as zeros, then the end blocks. */
function fixture(): Readable {
  const big = 210_000_000;
  async function* gen() {
    yield Buffer.concat([
      header('usr/', { type: '5', mode: 0o755 }),
      ...file('usr/bin/su', 'x', 0o4755),
      ...file('usr/bin/plain', 'x', 0o755),
      header('app/', { type: '5', mode: 0o777 }),
      header('tmp/', { type: '5', mode: 0o1777 }),
      header('tmp/cache/', { type: '5', mode: 0o777 }),
      ...file('app/.env', 'SECRET=1'),
      ...file('app/server.js', 'console.log(1)'),
      header('etc/ssl/certs/ca.pem', { type: '2' }),
      ...file('usr/lib/python3/site-packages/certifi/cacert.pem', 'x'),
      ...pax('app/' + 'deep/'.repeat(30) + 'id_rsa'),
      ...file('placeholder', 'k'),
      ...file('var/lib/apt/lists/deb.debian.org_dists', 'x'),
      ...file('root/.npm/_cacache/index', 'x'),
      header('models/big.bin', { size: big }),
    ]);
    const chunk = Buffer.alloc(1 << 20);
    for (let left = big; left > 0; left -= chunk.length) yield left >= chunk.length ? chunk : chunk.subarray(0, left);
    yield Buffer.concat([pad(big), Buffer.alloc(1024)]);
  }
  return Readable.from(gen());
}

test('image checks: setuid, world-writable folders, secret-looking files, caches and large files, from tar headers', async () => {
  const r = await inspectFiles('img', { exportTar: () => fixture() });
  assert.deepEqual(r.setuid, ['/usr/bin/su']);
  assert.deepEqual(r.worldWritable, ['/app']);
  assert.deepEqual(r.secrets, ['/app/.env', '/app/' + 'deep/'.repeat(30) + 'id_rsa']);
  assert.deepEqual(r.caches, ['/var/lib/apt/lists', '/root/.npm']);
  assert.deepEqual(r.large, [{ path: '/models/big.bin', bytes: 210_000_000 }]);
});

test('without an exporter, a container is created, exported and always removed', async () => {
  const calls: string[][] = [];
  const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '', timedOut: false, truncated: false, notFound: false });
  const runner = async (_c: string, args: string[]) => { calls.push(args); return ok(); };
  let exported = '';
  const spawnExport = (id: string) => { exported = id; return new Readable({ read() { this.destroy(new Error('export broke')); } }); };
  await assert.rejects(inspectFiles('img', undefined, runner, undefined, spawnExport), /export broke/);
  assert.deepEqual(calls.map(c => c[0]), ['create', 'rm']);
  const name = calls[0][calls[0].indexOf('--name') + 1];
  assert.match(name, /^cha-files-[\w-]+$/);
  assert.equal(exported, name);
  assert.deepEqual(calls[1], ['rm', '-f', name]);
});

test('the named container is removed even when create fails (a cancel can stop it half way)', async () => {
  const calls: string[][] = [];
  const runner = async (_c: string, args: string[]) => { calls.push(args); return { code: args[0] === 'create' ? 1 : 0, stdout: '', stderr: 'Cancelled', timedOut: false, truncated: false, notFound: false }; };
  await assert.rejects(inspectFiles('img', undefined, runner), /docker create failed/);
  assert.deepEqual(calls.map(c => c[0]), ['create', 'rm']);
  assert.equal(calls[1][2], calls[0][calls[0].indexOf('--name') + 1]);
});

test('the ustar prefix is used only with the exact "ustar\\0" magic (GNU tar puts other data there)', async () => {
  const gnu = header('etc/passwd');
  gnu.write('ustar  \0', 257);
  gnu.write('garbage', 345);
  const r = await inspectFiles('img', { exportTar: () => Readable.from([Buffer.concat([header('x/', { type: '5', mode: 0o777 }), gnu, Buffer.alloc(1024)])]) });
  assert.deepEqual(r.worldWritable, ['/x']);
  const prefixed = header('id_rsa');
  prefixed.write('root/.ssh', 345);
  const r2 = await inspectFiles('img', { exportTar: () => Readable.from([Buffer.concat([prefixed, Buffer.alloc(1024)])]) });
  assert.deepEqual(r2.secrets, ['/root/.ssh/id_rsa']);
  const gnuKey = header('id_rsa');
  gnuKey.write('ustar  \0', 257);
  gnuKey.write('root/.ssh', 345);
  const r3 = await inspectFiles('img', { exportTar: () => Readable.from([Buffer.concat([gnuKey, Buffer.alloc(1024)])]) });
  assert.deepEqual(r3.secrets, ['/id_rsa']);
});
