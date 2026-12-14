import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AiBackend } from './index';
import { run, Runner, ENV_ALLOW, Cancelled } from '../docker/run';

/** A coding agent's own CLI that the user installed and signed into. CHA never sees its login. */
export interface CliAgent { id: 'claude-code' | 'copilot-cli'; command: string; label: string }

const AGENTS: Record<CliAgent['id'], CliAgent> = {
  'claude-code': { id: 'claude-code', command: 'claude', label: 'Claude Code' },
  'copilot-cli': { id: 'copilot-cli', command: 'copilot', label: 'Copilot CLI' },
};
// Copilot CLI has no flag that guarantees zero tools, takes the prompt only on its command line and has no system prompt flag.
const supported = (agent: CliAgent['id']) => {
  if (agent !== 'claude-code') throw new Error(`${AGENTS[agent].label} is not supported yet: CHA cannot turn all of its tools off.`);
  return AGENTS[agent];
};

// The user's own login and network setup for their CLI: passed through, never read by CHA. Other tokens stay out.
const CLI_ENV = ['USER', 'LOGNAME', 'CLAUDE_CONFIG_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
  'CLOUD_ML_REGION', 'GOOGLE_APPLICATION_CREDENTIALS'];
const CLI_ENV_PREFIX = /^(ANTHROPIC_|CLAUDE_CODE_|AWS_|VERTEX_REGION_)/;

/** The env a CLI agent gets: CHA's usual allowlist plus what the CLI needs to find its login, proxy and cloud provider. */
export function cliEnv(src: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) {
    const K = k.toUpperCase();
    if (v !== undefined && (ENV_ALLOW.includes(K) || CLI_ENV.includes(K) || CLI_ENV_PREFIX.test(K)) && !K.startsWith('DOCKER_')) env[k] = v;
  }
  return env;
}

/**
 * How to start the CLI without a shell. On Windows an npm install has only a .cmd shim, which Node will not start without cmd.exe
 * (and cmd.exe would mangle the multi-line system prompt): read the shim's target and run it directly, a .js file through node.
 */
export function resolveCli(command: string, env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): { cmd: string; pre: string[] } {
  if (platform !== 'win32') return { cmd: command, pre: [] };
  const dirs = (Object.entries(env).find(([k]) => k.toUpperCase() === 'PATH')?.[1] ?? '').split(';').filter(Boolean);
  for (const dir of dirs) {
    if (fs.existsSync(path.join(dir, `${command}.exe`))) return { cmd: command, pre: [] };
    const shim = path.join(dir, `${command}.cmd`);
    if (!fs.existsSync(shim)) continue;
    const target = [...fs.readFileSync(shim, 'utf8').matchAll(/"%~?dp0%?\\([^"%]+\.(?:js|exe))"/gi)].map(m => m[1]).filter(t => !/(^|\\)node\.exe$/i.test(t)).at(-1);
    const full = target && path.join(dir, target);
    if (!full || !fs.existsSync(full)) continue;
    if (/\.exe$/i.test(full)) return { cmd: full, pre: [] };
    const node = path.join(dir, 'node.exe');
    return { cmd: fs.existsSync(node) ? node : 'node', pre: [full] };
  }
  return { cmd: command, pre: [] };
}

/** The agent's arguments: print mode, no tools, no MCP servers, no saved session. The user text goes on stdin. */
export function cliArgs(agent: CliAgent['id'], model: string, system: string): string[] {
  supported(agent);
  // The model comes from settings: it must never read as a flag or carry anything but a name.
  if (!/^[A-Za-z0-9][\w.\-\[\]]*$/.test(model)) throw new Error(`"${model.slice(0, 40)}" is not a valid model name for ${AGENTS[agent].label}. Choose one with "CHA: Choose AI agent".`);
  return ['-p', '--model', model, '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--output-format', 'text', '--system-prompt', system];
}

/** An answer is a few KB; more is a broken CLI. */
const MAX_OUTPUT = 4 * 1024 * 1024;

/**
 * Asks the agent's CLI, run without a shell in a new empty temp folder (no project CLAUDE.md or .mcp.json), removed afterwards.
 * A timeout, cancel, non-zero exit or "not signed in" text rejects; the caller goes on without AI.
 */
export function cliBackend(agent: CliAgent['id'], model: string,
  opts: { timeoutMs?: number; spawn?: typeof import('child_process').spawn; /** Where PATH and the CLI's env come from (default process.env). */ env?: NodeJS.ProcessEnv } = {}): AiBackend {
  const a = supported(agent), timeoutMs = opts.timeoutMs ?? 180_000, spawn = opts.spawn ?? nodeSpawn, src = opts.env ?? process.env;
  return {
    name: `${model.charAt(0).toUpperCase()}${model.slice(1)} via ${a.label}`,
    ask: (system, user, signal) => new Promise<string>((resolve, reject) => {
      if (signal?.aborted) { reject(new Cancelled()); return; }
      let args: string[];
      try { args = cliArgs(agent, model, system); } catch (e) { reject(e); return; }
      const { cmd, pre } = resolveCli(a.command, src);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-ai-'));
      // On Windows a process the CLI started can hold the folder for a moment after exit: retry in the background for 30 s.
      const clean = (tries = 0) => {
        try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { if (tries < 30) setTimeout(() => clean(tries + 1), 1000).unref(); }
      };
      const out: Buffer[] = [], err: Buffer[] = [];
      let settled = false;
      let child: ReturnType<typeof nodeSpawn>;
      try { child = spawn(cmd, [...pre, ...args], { cwd, env: cliEnv(src), shell: false, windowsHide: true }); } catch (e) { clean(); reject(e); return; }
      const finish = (e: Error | null, text = '') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (e) child.kill();
        clean();
        if (e) reject(e); else resolve(text);
      };
      const onAbort = () => finish(new Cancelled());
      const timer = setTimeout(() => finish(new Error(`${a.label} did not answer within ${timeoutMs / 1000} s.`)), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      let bytes = 0;
      const collect = (to: Buffer[]) => (d: Buffer) => {
        if (settled) return;
        if ((bytes += d.length) > MAX_OUTPUT) finish(new Error(`${a.label} sent more than ${MAX_OUTPUT / 1048576} MB and was stopped.`)); else to.push(d);
      };
      child.stdout?.on('data', collect(out));
      child.stderr?.on('data', collect(err));
      child.on('error', (e: NodeJS.ErrnoException) => finish(new Error(e.code === 'ENOENT' ? `${a.label} is not installed (the ${a.command} command was not found).` : `${a.label} could not start: ${e.message}`)));
      child.on('close', (code: number | null) => {
        const stdout = Buffer.concat(out).toString('utf8'), stderr = Buffer.concat(err).toString('utf8');
        // Only a failed run is read for the sign-in text: a good answer may well contain those words.
        if (code !== 0 && /Please run \/login|not logged in/i.test(stdout + stderr)) finish(new Error(`${a.label} is not signed in. Run "claude auth login" in a terminal, then try again.`));
        else if (code !== 0) finish(new Error(`${a.label} stopped (exit code ${code}): ${stderr.trim().slice(0, 300) || 'no message'}`));
        else finish(null, stdout);
      });
      child.stdin?.on('error', () => { /* the process ended before reading: its exit code reports why */ });
      child.stdin?.end(user);
    }),
  };
}

/** Installed (a version call works), then signed in (only `loggedIn` is read from the status). */
export async function agentState(agent: CliAgent['id'], runner: Runner = run, src: NodeJS.ProcessEnv = process.env): Promise<'missing' | 'logged-out' | 'ready'> {
  const a = supported(agent), { cmd, pre } = resolveCli(a.command, src), env = cliEnv(src);
  const v = await runner(cmd, [...pre, '--version'], { timeoutMs: 15_000, env });
  if (v.notFound || v.code !== 0) return 'missing';
  const s = await runner(cmd, [...pre, 'auth', 'status', '--json'], { timeoutMs: 15_000, env });
  try { return JSON.parse(s.stdout).loggedIn === true ? 'ready' : 'logged-out'; } catch { return 'logged-out'; }
}
