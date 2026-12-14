import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { cliArgs, cliBackend, agentState, resolveCli, cliEnv } from './cli';
import type { RunResult } from '../docker/run';

/** A folder like %APPDATA%\npm after `npm i -g @anthropic-ai/claude-code`: claude.cmd and the package's cli.js, no claude.exe. */
function npmFolder(withNode = false): { dir: string; cliJs: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-test-npm-'));
  const pkg = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'cli.js'), '');
  if (withNode) fs.writeFileSync(path.join(dir, 'node.exe'), '');
  fs.writeFileSync(path.join(dir, 'claude.cmd'), [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0',
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', ')',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*', ''].join('\r\n'));
  return { dir, cliJs: path.join(pkg, 'cli.js') };
}

test('resolveCli: an npm install on Windows runs node with the package script, never the .cmd', { skip: process.platform !== 'win32' }, () => {
  const npm = npmFolder(), npmNode = npmFolder(true);
  const native = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-test-exe-'));
  fs.writeFileSync(path.join(native, 'claude.exe'), '');
  try {
    assert.deepEqual(resolveCli('claude', { Path: `${npm.dir};C:\\nowhere` }, 'win32'), { cmd: 'node', pre: [npm.cliJs] });
    assert.deepEqual(resolveCli('claude', { PATH: npmNode.dir }, 'win32'), { cmd: path.join(npmNode.dir, 'node.exe'), pre: [npmNode.cliJs] });
    assert.deepEqual(resolveCli('claude', { Path: `${native};${npm.dir}` }, 'win32'), { cmd: 'claude', pre: [] }, 'a native claude.exe earlier on PATH wins');
    assert.deepEqual(resolveCli('claude', { Path: 'C:\\nowhere' }, 'win32'), { cmd: 'claude', pre: [] });
    assert.deepEqual(resolveCli('claude', { PATH: npm.dir }, 'linux'), { cmd: 'claude', pre: [] });
  } finally { for (const d of [npm.dir, npmNode.dir, native]) fs.rmSync(d, { recursive: true, force: true }); }
});

test('resolveCli: outside Windows the command is used as it is', () => {
  assert.deepEqual(resolveCli('claude', { PATH: '/usr/bin' }, 'linux'), { cmd: 'claude', pre: [] });
});

test('cli backend and agentState use the resolved npm install', { skip: process.platform !== 'win32' }, async () => {
  const npm = npmFolder();
  try {
    const { spawn, seen } = fakeSpawn('OK');
    await cliBackend('claude-code', 'sonnet', { spawn, env: { Path: npm.dir } }).ask('S', 'U');
    assert.equal(seen.cmd, 'node');
    assert.deepEqual(seen.args.slice(0, 2), [npm.cliJs, '-p']);
    assert.equal(seen.shell, false);
    const calls: string[][] = [];
    await agentState('claude-code', async (cmd, args) => { calls.push([cmd, ...args]); return { code: 0, stdout: '{"loggedIn": true}', stderr: '', timedOut: false, truncated: false, notFound: false }; }, { Path: npm.dir });
    assert.deepEqual(calls[0], ['node', npm.cliJs, '--version']);
  } finally { fs.rmSync(npm.dir, { recursive: true, force: true }); }
});

test('cliEnv passes what the CLI needs to find its login and network, and nothing else', () => {
  const src = {
    Path: 'p', SystemRoot: 'r', TEMP: 't', TMP: 't', HOME: 'h', USERPROFILE: 'u', USER: 'me', LOGNAME: 'me', APPDATA: 'a', LOCALAPPDATA: 'l',
    XDG_CONFIG_HOME: 'x', CLAUDE_CONFIG_DIR: 'c', https_proxy: 'hp', HTTP_PROXY: 'hp', no_proxy: 'n', NODE_EXTRA_CA_CERTS: 'ca', SSL_CERT_FILE: 'ca',
    ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'b', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', AWS_REGION: 'us', AWS_PROFILE: 'p',
    CLOUD_ML_REGION: 'g', ANTHROPIC_VERTEX_PROJECT_ID: 'v', GOOGLE_APPLICATION_CREDENTIALS: 'f',
    GITHUB_TOKEN: 'x', OPENAI_API_KEY: 'x', NPM_TOKEN: 'x', GH_TOKEN: 'x', MY_SECRET: 'x', DOCKER_HOST: 'x',
  };
  const env = cliEnv(src);
  for (const k of Object.keys(src).filter(k => !/^(GITHUB_TOKEN|OPENAI_API_KEY|NPM_TOKEN|GH_TOKEN|MY_SECRET|DOCKER_HOST)$/.test(k))) assert.equal(env[k], src[k as keyof typeof src], k);
  for (const k of ['GITHUB_TOKEN', 'OPENAI_API_KEY', 'NPM_TOKEN', 'GH_TOKEN', 'MY_SECRET', 'DOCKER_HOST']) assert.equal(k in env, false, k);
});

test('cli backend gives the child the CLI env', async () => {
  const { spawn, seen } = fakeSpawn('OK');
  await cliBackend('claude-code', 'sonnet', { spawn, env: { ANTHROPIC_BASE_URL: 'b', GITHUB_TOKEN: 'x' } }).ask('S', 'U');
  assert.equal(seen.env.ANTHROPIC_BASE_URL, 'b');
  assert.equal('GITHUB_TOKEN' in seen.env, false);
});

test('an exit 0 answer that says "not logged in" is still the answer', async () => {
  const { spawn } = fakeSpawn('{"reasons": "the app is not logged in as root"}', 0);
  assert.equal(await cliBackend('claude-code', 'sonnet', { spawn }).ask('S', 'U'), '{"reasons": "the app is not logged in as root"}');
});

test('a model that is not a plain name is refused before anything runs', async () => {
  for (const bad of ['--tools', 'sonnet --x', '', '-p', 'a"b', 'x\ny']) {
    assert.throws(() => cliArgs('claude-code', bad, 'S'), /not a valid model name/, bad);
    const { spawn, seen } = fakeSpawn('OK');
    await assert.rejects(cliBackend('claude-code', bad, { spawn }).ask('S', 'U'), /not a valid model name/);
    assert.equal(seen.cmd, '', 'never spawned');
  }
  assert.doesNotThrow(() => cliArgs('claude-code', 'claude-sonnet-4-6[1m]', 'S'));
  assert.doesNotThrow(() => cliArgs('claude-code', 'us.anthropic.claude-opus-5-5', 'S'));
});

/** A child process that answers `reply` on stdout (and `err` on stderr) with `code`, or never exits when code is null. */
function fakeSpawn(reply: string, code: number | null = 0, err = '') {
  const seen = { cmd: '', args: [] as string[], cwd: '', stdin: '', killed: false, shell: undefined as unknown, env: {} as Record<string, string> };
  const spawn = ((cmd: string, args: string[], opts: { cwd: string; shell?: unknown; env: Record<string, string> }) => {
    Object.assign(seen, { cmd, args, cwd: opts.cwd, shell: opts.shell, env: opts.env });
    const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill(): boolean };
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { seen.killed = true; return true; };
    child.stdin.on('data', d => { seen.stdin += d; });
    child.stdin.on('finish', () => {
      if (code === null) return;
      child.stdout.end(reply); child.stderr.end(err);
      setImmediate(() => child.emit('close', code));
    });
    return child;
  }) as unknown as typeof import('child_process').spawn;
  return { spawn, seen };
}

test('cliArgs for claude', () => {
  assert.deepEqual(cliArgs('claude-code', 'sonnet', 'S'),
    ['-p', '--model', 'sonnet', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--output-format', 'text', '--system-prompt', 'S']);
});

test('cli backend sends user text on stdin and returns stdout', async () => {
  const { spawn, seen } = fakeSpawn('OK\n');
  const b = cliBackend('claude-code', 'sonnet', { spawn });
  assert.equal(b.name, 'Sonnet via Claude Code');
  assert.equal(await b.ask('SYS', 'FROM x\nRUN echo "$(id)"'), 'OK\n');
  assert.equal(seen.cmd, 'claude');
  assert.equal(seen.shell, false);
  assert.equal(seen.stdin, 'FROM x\nRUN echo "$(id)"');
  assert.equal(seen.args.at(-1), 'SYS');
  assert.ok(!seen.args.some(a => a.includes('FROM x')), 'the user text never goes on the command line');
  assert.match(seen.cwd, /cha-ai-/);
  assert.equal(fs.existsSync(seen.cwd), false, 'the temp folder is removed');
});

test('cli backend times out and reports', async () => {
  const { spawn, seen } = fakeSpawn('', null);
  await assert.rejects(cliBackend('claude-code', 'haiku', { spawn, timeoutMs: 20 }).ask('S', 'U'), /Claude Code did not answer within/);
  assert.equal(seen.killed, true);
  assert.equal(fs.existsSync(seen.cwd), false);
});

test('not logged in text is reported', async () => {
  for (const [out, err] of [['Invalid API key · Please run /login', ''], ['', 'Error: not logged in']]) {
    const { spawn } = fakeSpawn(out, 1, err);
    await assert.rejects(cliBackend('claude-code', 'sonnet', { spawn }).ask('S', 'U'), /Claude Code is not signed in/);
  }
  const { spawn } = fakeSpawn('', 2, 'boom');
  await assert.rejects(cliBackend('claude-code', 'sonnet', { spawn }).ask('S', 'U'), /Claude Code stopped \(exit code 2\): boom/);
});

test('cli backend: cancel kills the process', async () => {
  const { spawn, seen } = fakeSpawn('', null);
  const ac = new AbortController();
  const p = cliBackend('claude-code', 'sonnet', { spawn }).ask('S', 'U', ac.signal);
  ac.abort();
  await assert.rejects(p, /Cancelled/);
  assert.equal(seen.killed, true);
});

test('agentState gives missing, logged-out or ready', async () => {
  const res = (o: Partial<RunResult>): RunResult => ({ code: 0, stdout: '', stderr: '', timedOut: false, truncated: false, notFound: false, ...o });
  const runner = (version: Partial<RunResult>, status: Partial<RunResult>) => {
    const calls: string[][] = [];
    return { calls, run: async (cmd: string, args: string[]) => { calls.push([cmd, ...args]); return res(args[0] === '--version' ? version : status); } };
  };
  const missing = runner({ notFound: true, code: 127 }, {});
  assert.equal(await agentState('claude-code', missing.run), 'missing');
  assert.equal(missing.calls.length, 1);
  assert.equal(await agentState('claude-code', runner({ stdout: '2.1.110' }, { code: 1, stdout: '{"loggedIn": false}' }).run), 'logged-out');
  assert.equal(await agentState('claude-code', runner({ stdout: '2.1.110' }, { stdout: 'not json' }).run), 'logged-out');
  const ready = runner({ stdout: '2.1.110' }, { stdout: '{"loggedIn": true, "authMethod": "x"}' });
  assert.equal(await agentState('claude-code', ready.run), 'ready');
  assert.deepEqual(ready.calls, [['claude', '--version'], ['claude', 'auth', 'status', '--json']]);
});

test('cli backend: an endless answer is stopped', async () => {
  const { spawn } = fakeSpawn('x'.repeat(5 * 1024 * 1024));
  await assert.rejects(cliBackend('claude-code', 'sonnet', { spawn }).ask('S', 'U'), /more than 4 MB/);
});
