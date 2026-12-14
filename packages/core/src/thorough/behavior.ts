import { randomUUID } from 'node:crypto';
import { run, Runner } from '../docker/run';
import type { OwnerCheck } from './context';
import { parseMaps, USAGE_SCRIPT } from './usage';

export const LOCKED_DOWN = ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '1g', '--pids-limit', '512'];
export const PROBE_IMAGE = 'busybox:1.37@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec';

export interface ObserveContext { ports: number[]; healthPath?: string; envFile?: string; waitSeconds?: number; pollMs?: number; settleMs?: number; runId: string; lockedDown?: boolean; /** The owner's HTTP check. */ check?: OwnerCheck;
  /** Also record which files (executables, libraries) the app's processes have loaded. */ collectUsage?: boolean }
export interface Behaviour {
  started: boolean; stayedUp: boolean; exitCode: number | null;
  portsAnswering: number[]; healthStatus: number | null; logsTail: string; lockedDown: boolean;
  /** Seconds until every port answered (services only). */ readySeconds?: number; /** How long CHA waited at most. */ waitedSeconds?: number;
  /** The owner's check: status returned, expected text found, and both as expected. */ check?: { status: number | null; textFound: boolean; passed: boolean };
  /** Last 5 non-empty log lines (jobs are judged by exit code and these). */ lastLines?: string[];
  /** Paths the container added or changed (docker diff). */ written?: string[];
  /** Files the app's processes had loaded near the end of the run (collectUsage); absent when they could not be read. */ loaded?: string[];
}
export interface Comparison { verdict: 'pass' | 'fail' | 'not-verified'; notes: string[] }

type Probe = (args: string[], env?: string[]) => ReturnType<Runner>;

/** Send the owner's request from the probe container. BusyBox wget does GET and POST; PUT goes through nc. */
async function sendCheck(c: OwnerCheck, host: string, port: number, probe: Probe): Promise<NonNullable<Behaviour['check']>> {
  let status: number | null = null, body = '';
  if (c.method === 'PUT') {
    // The request travels as an env value and is only ever expanded inside quotes: never run as shell code.
    const req = [`PUT ${c.path} HTTP/1.0`, `Host: ${host}`, ...(c.contentType ? [`Content-Type: ${c.contentType}`] : []),
      `Content-Length: ${Buffer.byteLength(c.body ?? '')}`, 'Connection: close', '', c.body ?? ''].join('\r\n');
    const r = await probe(['sh', '-c', 'printf "%s" "$CHA_REQ" | nc -w 5 "$0" "$1"', host, String(port)], ['-e', `CHA_REQ=${req}`]);
    const m = /^HTTP\/[\d.]+\s+(\d{3})/.exec(r.stdout);
    status = m ? Number(m[1]) : null;
    body = r.stdout.split('\r\n\r\n').slice(1).join('\r\n\r\n');
  } else {
    const r = await probe(['wget', '-S', '-O', '-', '-T', '5', ...(c.contentType ? ['--header', `Content-Type: ${c.contentType}`] : []),
      ...(c.method === 'POST' ? ['--post-data', c.body ?? ''] : []), `http://${host}:${port}${c.path}`]);
    const all = [...r.stderr.matchAll(/HTTP\/[\d.]+\s+(\d{3})/g)];   // the last one, after any redirects
    status = all.length ? Number(all[all.length - 1][1]) : null;
    body = r.stdout;
  }
  const textFound = c.expectText === undefined || body.includes(c.expectText);
  return { status, textFound, passed: status === c.expectStatus && textFound };
}

/** After every port answers, keep watching this long to catch an app that crashes right after starting. */
export const SETTLE_MS = 5000;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * Run the image and write down what it does. A service is watched until every port answers (up to waitSeconds)
 * and then a few seconds more, so slow starters (an ML model loading) are not failed and fast ones finish early. Services get an internal-only
 * network (no outside access) and are probed from a tiny busybox container on that network.
 */
export async function observe(image: string, ctx: ObserveContext, runner: Runner = run): Promise<Behaviour> {
  const locked = ctx.lockedDown !== false;
  const service = ctx.ports.length > 0;
  const id = randomUUID().slice(0, 8);
  const name = `cha-obs-${id}`, net = `cha-${ctx.runId}-${id}`.toLowerCase().replace(/[^a-z0-9_.-]/g, '-');
  const b: Behaviour = { started: false, stayedUp: false, exitCode: null, portsAnswering: [], healthStatus: null, logsTail: '', lockedDown: locked };
  const probe: Probe = (args, env = []) => runner('docker', ['run', '--rm', `--network=${net}`, ...LOCKED_DOWN, ...env, PROBE_IMAGE, ...args], { timeoutMs: 20_000 });

  if (service) await runner('docker', ['network', 'create', '--internal', net], { timeoutMs: 20_000 });
  try {
    const started = await runner('docker', ['run', '-d', '--name', name, `--network=${service ? net : 'none'}`, ...(locked ? LOCKED_DOWN : []),
      ...(ctx.envFile ? ['--env-file', ctx.envFile] : []), image], { timeoutMs: 60_000 });
    if (started.code !== 0) { b.logsTail = started.stderr.slice(-2000); return b; }
    b.started = true;

    const t0 = Date.now();
    b.waitedSeconds = ctx.waitSeconds ?? 20;
    let deadline = t0 + b.waitedSeconds * 1000;
    let running = true;
    while (Date.now() < deadline) {
      const s = await runner('docker', ['inspect', '-f', '{{.State.Running}} {{.State.ExitCode}}', name], { timeoutMs: 15_000 });
      const [r, code] = s.stdout.trim().split(' ');
      running = r === 'true';
      if (!running) { b.exitCode = Number(code); break; }
      if (service && b.portsAnswering.length < ctx.ports.length) {
        for (const p of ctx.ports) if (!b.portsAnswering.includes(p) && (await probe(['nc', '-z', '-w', '2', name, String(p)])).code === 0) b.portsAnswering.push(p);
        if (b.portsAnswering.length === ctx.ports.length) { b.readySeconds = Math.round((Date.now() - t0) / 1000); deadline = Math.min(deadline, Date.now() + (ctx.settleMs ?? SETTLE_MS)); }
      }
      await sleep(ctx.pollMs ?? 1000);
    }
    b.stayedUp = running;
    if (running && ctx.healthPath && b.portsAnswering.length) {
      const h = await probe(['wget', '-S', '-q', '-O', '/dev/null', '-T', '3', `http://${name}:${b.portsAnswering[0]}${ctx.healthPath}`]);
      const m = /HTTP\/[\d.]+\s+(\d{3})/.exec(h.stderr + h.stdout);
      b.healthStatus = m ? Number(m[1]) : null;
    }
    if (running && ctx.check && b.portsAnswering.length) b.check = await sendCheck(ctx.check, name, b.portsAnswering[0], probe);
    // After the checks, so libraries loaded to answer them count. The probe shares only the PID namespace; reading another
    // container's maps needs SYS_PTRACE, the one capability added. Works on images with no shell.
    if (running && ctx.collectUsage) {
      const u = await runner('docker', ['run', '--rm', '--network=none', `--pid=container:${name}`, ...LOCKED_DOWN, '--cap-add', 'SYS_PTRACE', PROBE_IMAGE, 'sh', '-c', USAGE_SCRIPT], { timeoutMs: 30_000 });
      const loaded = u.code === 0 ? parseMaps(u.stdout) : [];
      if (loaded.length) b.loaded = loaded;
    }
    const logs = await runner('docker', ['logs', '--tail', '50', name], { timeoutMs: 15_000 });
    b.logsTail = (logs.stdout + logs.stderr).slice(-2000);
    b.lastLines = (logs.stdout + logs.stderr).split(/\r?\n/).filter(l => l.trim()).slice(-5);
    // What the app wrote (rule A keeps only those folders writable). Works on a stopped container too.
    const diff = await runner('docker', ['diff', name], { timeoutMs: 30_000 });
    if (diff.code === 0) b.written = diff.stdout.split(/\r?\n/).flatMap(l => /^[AC] (\/.*)$/.exec(l)?.[1] ?? []);
    return b;
  } finally {
    await runner('docker', ['rm', '-f', name], { timeoutMs: 30_000 });
    if (service) await runner('docker', ['network', 'rm', net], { timeoutMs: 20_000 });
  }
}

/** The candidate must do what the original did — never more. */
export function compare(original: Behaviour, candidate: Behaviour): Comparison {
  if (!original.started) return { verdict: 'not-verified', notes: ['The original image did not start here, so behavior could not be compared.'] };
  // An original that crashes (often: it needs settings, secrets or services CHA does not have) proves nothing about a candidate.
  if (!original.stayedUp && original.exitCode !== 0)
    return { verdict: 'not-verified', notes: [`The original image exited with code ${original.exitCode} here, so behavior could not be compared.`] };
  const notes: string[] = [];
  if (!candidate.started) notes.push('Did not start.');
  if (original.stayedUp && !candidate.stayedUp) notes.push(`Stopped (exit code ${candidate.exitCode}) while the original kept running.`);
  if (!original.stayedUp && candidate.exitCode !== original.exitCode)
    notes.push(`Exit code ${candidate.exitCode}; the original exited with ${original.exitCode}.${candidate.lastLines?.length ? ` Last output: ${candidate.lastLines.join(' | ')}` : ''}`);
  const lost = original.portsAnswering.filter(p => !candidate.portsAnswering.includes(p));
  if (lost.length) notes.push(candidate.stayedUp && candidate.portsAnswering.length === 0
    ? `Port ${lost.join(', ')} did not answer within ${candidate.waitedSeconds ?? '?'} seconds, though the container kept running (the original answered after ${original.readySeconds ?? '?'} s).`
    : `Port ${lost.join(', ')} stopped answering.`);
  if (original.healthStatus !== null && (candidate.healthStatus === null || Math.floor(candidate.healthStatus / 100) !== Math.floor(original.healthStatus / 100)))
    notes.push(`Health check returned ${candidate.healthStatus ?? 'nothing'}; the original returned ${original.healthStatus}.`);
  if (original.check?.passed && !candidate.check?.passed) {
    const c = candidate.check;
    notes.push(`The owner's check ${c ? `returned ${c.status ?? 'nothing'}${c.textFound ? '' : ' without the expected text'}` : 'got no answer'}; the original passed it (${original.check.status}).`);
  }
  const verdict = notes.length ? 'fail' : 'pass';
  // Jobs: the exit code decides; different output (timestamps, counts) is only shown.
  if (!original.stayedUp && candidate.exitCode === original.exitCode && original.lastLines && candidate.lastLines
    && original.lastLines.join('\n') !== candidate.lastLines.join('\n'))
    notes.push(`Same exit code, but the last lines differ: "${candidate.lastLines.join(' | ')}"; the original ended with "${original.lastLines.join(' | ')}".`);
  return { verdict, notes };
}
