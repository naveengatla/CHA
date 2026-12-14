import { run, Runner } from './run';

/** Is the DHI registry usable? 'login' means Docker is not logged in to dhi.io; 'offline' is anything else that failed. */
export async function dhiReachable(runner: Runner = run): Promise<'ok' | 'login' | 'offline'> {
  const r = await runner('docker', ['buildx', 'imagetools', 'inspect', 'dhi.io/node:22'], { timeoutMs: 20_000 });
  if (r.code === 0) return 'ok';
  // Docker itself not reachable ("permission denied … docker.sock") is not a registry refusal.
  if (/docker\.sock|docker_engine|Cannot connect to the Docker daemon/i.test(r.stderr)) return 'offline';
  return /unauthorized|authentication required|denied/i.test(r.stderr) ? 'login' : 'offline';
}
