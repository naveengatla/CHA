import { spawn } from 'node:child_process';

export interface RunOptions { timeoutMs?: number; cwd?: string; env?: Record<string, string>; maxBytes?: number; /** Abort kills the command. */ signal?: AbortSignal }
export interface RunResult { code: number; stdout: string; stderr: string; timedOut: boolean; truncated: boolean; notFound: boolean }
export type Runner = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

// Only what docker / scanners need to find themselves and their config. Everything else
// (tokens, cloud credentials, API keys) stays out of child processes.
export const ENV_ALLOW = ['PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME',
  'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY'];

export function allowedEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && ENV_ALLOW.includes(k.toUpperCase())) env[k] = v;
  return { ...env, ...extra };
}

/** Run a command without a shell, with an env allowlist, a timeout and an output cap. Never throws. */
export const run: Runner = (cmd, args, opts = {}) => new Promise(resolve => {
  const { timeoutMs = 120_000, maxBytes = 8 * 1024 * 1024 } = opts;
  if (opts.signal?.aborted) { resolve({ code: 1, stdout: '', stderr: 'Cancelled', timedOut: false, truncated: false, notFound: false }); return; }
  const out: Buffer[] = [], err: Buffer[] = [];
  let outLen = 0, errLen = 0, truncated = false, timedOut = false, notFound = false;
  const child = spawn(cmd, args, { cwd: opts.cwd, env: allowedEnv(opts.env), shell: false, windowsHide: true });
  const collect = (bufs: Buffer[], isOut: boolean) => (chunk: Buffer) => {
    const used = isOut ? outLen : errLen;
    const room = maxBytes - used;
    if (room <= 0) { truncated = true; child.kill(); return; }
    const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
    if (part.length < chunk.length) { truncated = true; child.kill(); }
    bufs.push(part);
    if (isOut) outLen += part.length; else errLen += part.length;
  };
  child.stdout.on('data', collect(out, true));
  child.stderr.on('data', collect(err, false));
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
  const onAbort = () => child.kill();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  child.on('error', (e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') notFound = true; err.push(Buffer.from(String(e.message))); });
  child.on('close', code => {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
    resolve({ code: notFound ? -1 : code ?? 1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timedOut, truncated, notFound });
  });
});

export class Cancelled extends Error { constructor() { super('Cancelled.'); this.name = 'Cancelled'; } }
export const throwIfCancelled = (signal?: AbortSignal) => { if (signal?.aborted) throw new Cancelled(); };

/**
 * A runner whose commands stop when `signal` aborts, except clean-up commands (docker rm, image rm, network rm),
 * which must still run after a cancel.
 */
export function cancellable(runner: Runner, signal?: AbortSignal): Runner {
  if (!signal) return runner;
  return (cmd, args, opts = {}) => runner(cmd, args, args[0] === 'rm' || args[1] === 'rm' ? opts : { ...opts, signal });
}

export interface DockerStatus { ok: boolean; version?: string; message?: string }

export async function dockerAvailable(runner: Runner = run): Promise<DockerStatus> {
  const r = await runner('docker', ['version', '--format', '{{.Server.Version}}'], { timeoutMs: 15_000 });
  if (r.notFound) return { ok: false, message: 'Docker is not installed. Install Docker Desktop (Windows/macOS) or Docker Engine (Linux), then try again.' };
  if (r.code !== 0 || !r.stdout.trim()) return { ok: false, message: 'Docker is installed but not running. Start Docker Desktop (or the Docker service) and try again.' };
  return { ok: true, version: r.stdout.trim() };
}
