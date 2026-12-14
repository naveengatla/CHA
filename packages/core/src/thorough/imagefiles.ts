import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { run, Runner, allowedEnv, throwIfCancelled } from '../docker/run';

/** Problems found in an image's files (spec "Image checks"). Paths are absolute. */
export interface ImageChecks { setuid: string[]; worldWritable: string[]; secrets: string[]; caches: string[]; large: { path: string; bytes: number }[] }
interface TarEntry { path: string; mode: number; size: number; type: string }

export const LARGE_BYTES = 100_000_000;
const OPEN_DIRS = ['/tmp', '/var/tmp', '/dev/shm'];
const CACHES = ['/var/lib/apt/lists', '/root/.cache', '/root/.npm'];
const under = (p: string, dir: string) => p === dir || p.startsWith(dir + '/');
const round = (n: number) => Math.ceil(n / 512) * 512;
const text = (b: Buffer, from: number, to: number) => { const s = b.subarray(from, to); const z = s.indexOf(0); return s.subarray(0, z < 0 ? s.length : z).toString('utf8'); };

function headerSize(b: Buffer): number {
  if (b[124] & 0x80) { let n = 0; for (let i = 125; i < 136; i++) n = n * 256 + b[i]; return n; }   // base-256, files of 8 GB and more
  return parseInt(text(b, 124, 136).trim(), 8) || 0;
}

/** Walk the headers of a tar stream. File contents are skipped as they stream past, never kept. */
async function walkTar(stream: AsyncIterable<Buffer>, visit: (e: TarEntry) => void): Promise<void> {
  let block = Buffer.alloc(0), want = 512, skip = 0;
  let meta: { type: string; size: number } | null = null;
  let nextPath: string | undefined, nextSize: number | undefined;
  for await (const chunk of stream) {
    let c = chunk;
    while (c.length) {
      if (skip) { const n = Math.min(skip, c.length); skip -= n; c = c.subarray(n); continue; }
      const n = Math.min(want - block.length, c.length);
      block = Buffer.concat([block, c.subarray(0, n)]);
      c = c.subarray(n);
      if (block.length < want) continue;
      const b = block;
      block = Buffer.alloc(0); want = 512;
      if (meta) {   // PAX or GNU long-name data for the next entry: a few hundred bytes
        const data = b.subarray(0, meta.size).toString('utf8');
        if (meta.type === 'L') nextPath = data.replace(/\0[\s\S]*$/, '');
        else {
          nextPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data)?.[1] ?? nextPath;
          const s = /(?:^|\n)\d+ size=(\d+)\n/.exec(data)?.[1];
          if (s) nextSize = Number(s);
        }
        meta = null;
        continue;
      }
      if (b.every(x => x === 0)) continue;   // end-of-archive blocks
      const type = text(b, 156, 157) || '0', size = headerSize(b);
      if (type === 'x' || type === 'L') {
        if (size > 0 && size <= 1 << 20) { meta = { type, size }; want = round(size); } else skip = round(size);
        continue;
      }
      if (type === 'g') { skip = round(size); continue; }
      // POSIX ustar only: GNU tar ("ustar  \0") keeps other data where the prefix would be.
      const prefix = b.toString('latin1', 257, 263) === 'ustar\0' ? text(b, 345, 500) : '';
      const raw = nextPath ?? (prefix ? `${prefix}/${text(b, 0, 100)}` : text(b, 0, 100));
      const dataSize = nextSize ?? size;
      nextPath = nextSize = undefined;
      visit({ path: '/' + raw.replace(/^\.?\/+/, '').replace(/\/+$/, ''), mode: parseInt(text(b, 100, 108).trim(), 8) || 0, size: dataSize, type });
      skip = round(dataSize);
    }
  }
}

/** The image checks, read from a tar of the image's file system. */
export async function checkTar(stream: AsyncIterable<Buffer>): Promise<ImageChecks> {
  const r: ImageChecks = { setuid: [], worldWritable: [], secrets: [], caches: [], large: [] };
  await walkTar(stream, e => {
    const file = e.type === '0' || e.type === '7';
    const name = e.path.split('/').pop()!;
    if (file && e.mode & 0o6000) r.setuid.push(e.path);
    if (e.type === '5' && e.mode & 0o002 && !OPEN_DIRS.some(d => under(e.path, d))) r.worldWritable.push(e.path);
    // Name match only; contents are never read. CA bundles are certificates, not keys.
    const pem = name.endsWith('.pem') && name !== 'cacert.pem' && !under(e.path, '/etc/ssl') && !under(e.path, '/usr/share/ca-certificates');
    if (file && (name === '.env' || name === 'id_rsa' || name === '.npmrc' || pem)) r.secrets.push(e.path);
    const cache = CACHES.find(d => under(e.path, d) && e.path !== d);
    if (file && cache && !r.caches.includes(cache) && !(cache === '/var/lib/apt/lists' && (name === 'lock' || under(e.path, '/var/lib/apt/lists/partial')))) r.caches.push(cache);
    if (file && e.size > LARGE_BYTES) r.large.push({ path: e.path, bytes: e.size });
  });
  return r;
}

/** `docker export` of a container, streamed (images can be several GB). Fails the stream when docker fails. */
function exportContainer(id: string, signal?: AbortSignal): Readable {
  const out = new PassThrough();
  const child = spawn('docker', ['export', id], { env: allowedEnv(), shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d: Buffer) => { if (err.length < 4000) err += d.toString('utf8'); });
  child.stdout.pipe(out, { end: false });
  const timer = setTimeout(() => child.kill(), 20 * 60_000);
  const stop = () => child.kill();
  signal?.addEventListener('abort', stop, { once: true });
  child.on('error', e => out.destroy(e));
  child.on('close', code => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    if (code === 0) out.end(); else out.destroy(new Error(`docker export failed: ${err.trim().split('\n').slice(-3).join(' ') || `exit code ${code}`}`));
  });
  out.on('close', stop);   // the reader stopped early: stop docker too
  return out;
}

/**
 * Image checks: setuid/setgid programs, world-writable folders, secret-looking files, package caches, large files.
 * Without `deps`, a stopped container is created, exported and always removed.
 */
export async function inspectFiles(image: string, deps?: { exportTar(image: string): Readable }, runner: Runner = run, signal?: AbortSignal,
  spawnExport: (id: string, signal?: AbortSignal) => Readable = exportContainer): Promise<ImageChecks> {
  if (deps) return checkTar(deps.exportTar(image));
  // Named, so it can be removed even when a cancel stops `docker create` after Docker made the container.
  const name = `cha-files-${randomUUID()}`;
  try {
    // The command is never run; it only lets images with no CMD be created.
    const c = await runner('docker', ['create', '--name', name, image, 'cha-export'], { timeoutMs: 60_000 });
    if (c.code !== 0) { throwIfCancelled(signal); throw new Error(`docker create failed: ${c.stderr.trim().split('\n').slice(-3).join(' ')}`); }
    throwIfCancelled(signal);
    return await checkTar(spawnExport(name, signal));
  } finally {
    await runner('docker', ['rm', '-f', name], { timeoutMs: 30_000 });
  }
}
