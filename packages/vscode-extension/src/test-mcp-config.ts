import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildMcpConfig, writeMcpConfig, readMcpConfig, writeClaudeConfig, connections, connect, disconnect, updateKeep, serverScript } from './mcp-config';

test('serverScript: a dev session (F5) runs the source server, never a bundle left by an earlier package', () => {
  const ext = path.join('/repo', 'packages', 'vscode-extension'), bundled = path.join(ext, 'mcp', 'cha-mcp-server.js');
  const source = path.join(ext, '..', 'mcp-server', 'bin', 'cha-mcp-server.cjs');
  assert.equal(serverScript(ext, true, () => true), source);
  assert.equal(serverScript(ext, false, f => f === bundled), bundled);
  assert.equal(serverScript(ext, false, () => false), source);
});

function tempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cha-vscode-mcp-config-'));
}

test('buildMcpConfig produces a stdio server entry pointing at the given script', () => {
  // No cwd: every tool call passes the folder, and Copilot flags cwd as not migratable to .mcp.json.
  const config = buildMcpConfig('C:/repo/packages/mcp-server/bin/cha-mcp-server.cjs');
  assert.deepEqual(config, {
    servers: {
      cha: {
        type: 'stdio',
        command: 'node',
        args: ['C:/repo/packages/mcp-server/bin/cha-mcp-server.cjs']
      }
    }
  });
});

test('writeMcpConfig then readMcpConfig round-trips through .vscode/mcp.json', () => {
  const workspaceRoot = tempWorkspace();
  const config = buildMcpConfig('C:/repo/packages/mcp-server/bin/cha-mcp-server.cjs');
  writeMcpConfig(workspaceRoot, config);
  const configPath = path.join(workspaceRoot, '.vscode', 'mcp.json');
  assert.ok(fs.existsSync(configPath));
  assert.deepEqual(readMcpConfig(workspaceRoot), config);
});

test('readMcpConfig returns null when no config file exists yet', () => {
  const workspaceRoot = tempWorkspace();
  assert.equal(readMcpConfig(workspaceRoot), null);
});

test('writeMcpConfig merges into an existing mcp.json rather than clobbering other servers', () => {
  const workspaceRoot = tempWorkspace();
  fs.mkdirSync(path.join(workspaceRoot, '.vscode'), { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, '.vscode', 'mcp.json'), JSON.stringify({ servers: { other: { type: 'stdio', command: 'node', args: ['x.js'], cwd: workspaceRoot } } }));
  const config = buildMcpConfig('C:/repo/packages/mcp-server/bin/cha-mcp-server.cjs');
  writeMcpConfig(workspaceRoot, config);
  const merged = readMcpConfig(workspaceRoot)!;
  assert.ok(merged.servers.other);
  assert.ok(merged.servers.cha);
});

test('Claude Code: writes .mcp.json (mcpServers) at the workspace root and keeps other servers', () => {
  const root = tempWorkspace();
  fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
  writeClaudeConfig(root, 'C:/ext/mcp/cha-mcp-server.js');
  const j = JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8'));
  assert.deepEqual(j.mcpServers.cha, { type: 'stdio', command: 'node', args: ['C:/ext/mcp/cha-mcp-server.js'] });
  assert.ok(j.mcpServers.other);
});

test('connect passes cha.cleanup.keep to the MCP server as CHA_CLEANUP_KEEP (JSON array)', () => {
  const root = tempWorkspace();
  connect(root, 'copilot', 's.js', ['cha-candidate:mine']);
  connect(root, 'claude', 's.js', []);
  assert.deepEqual(readMcpConfig(root)!.servers.cha.env, { CHA_CLEANUP_KEEP: '["cha-candidate:mine"]' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8')).mcpServers.cha.env, { CHA_CLEANUP_KEEP: '[]' });
});

test('connections reports which assistants have CHA registered', () => {
  const root = tempWorkspace();
  assert.deepEqual(connections(root), { copilot: false, claude: false });
  writeMcpConfig(root, buildMcpConfig('s.js'));
  assert.deepEqual(connections(root), { copilot: true, claude: false });
  writeClaudeConfig(root, 's.js');
  assert.deepEqual(connections(root), { copilot: true, claude: true });
  fs.writeFileSync(path.join(root, '.mcp.json'), '{ broken');
  assert.equal(connections(root).claude, false);
});

test('disconnect removes only cha and keeps other servers', () => {
  const root = tempWorkspace();
  fs.mkdirSync(path.join(root, '.vscode'));
  fs.writeFileSync(path.join(root, '.vscode', 'mcp.json'), JSON.stringify({ servers: { cha: { type: 'stdio', command: 'node', args: ['s.js'] }, other: { type: 'stdio', command: 'x', args: [] } } }));
  disconnect(root, 'copilot');
  const j = JSON.parse(fs.readFileSync(path.join(root, '.vscode', 'mcp.json'), 'utf8'));
  assert.deepEqual(Object.keys(j.servers), ['other']);
  assert.equal(connections(root).copilot, false);
});

test('disconnect deletes the file when cha was all it held', () => {
  const root = tempWorkspace();
  fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { cha: { command: 'node' } } }));
  disconnect(root, 'claude');
  assert.equal(fs.existsSync(path.join(root, '.mcp.json')), false);
});

test('connect touches only the chosen assistant', () => {
  const root = tempWorkspace();
  connect(root, 'claude', 's.js');
  assert.ok(JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8')).mcpServers.cha);
  assert.equal(fs.existsSync(path.join(root, '.vscode', 'mcp.json')), false);
});

test('copilot connect then disconnect keeps other top-level keys and servers', () => {
  const root = tempWorkspace();
  fs.mkdirSync(path.join(root, '.vscode'));
  const f = path.join(root, '.vscode', 'mcp.json');
  fs.writeFileSync(f, JSON.stringify({ inputs: [{ id: 'k' }], servers: { x: { command: 'x' } } }));
  connect(root, 'copilot', 's.js');
  disconnect(root, 'copilot');
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.deepEqual(j, { inputs: [{ id: 'k' }], servers: { x: { command: 'x' } } });
});

test('connect throws and leaves an unparseable file unchanged', () => {
  const root = tempWorkspace();
  fs.mkdirSync(path.join(root, '.vscode'));
  const f = path.join(root, '.vscode', 'mcp.json');
  fs.writeFileSync(f, '{ broken');
  assert.throws(() => connect(root, 'copilot', 's.js'), /mcp\.json/);
  assert.equal(fs.readFileSync(f, 'utf8'), '{ broken');
  fs.writeFileSync(path.join(root, '.mcp.json'), '{ broken');
  assert.throws(() => connect(root, 'claude', 's.js'), /\.mcp\.json/);
  assert.throws(() => disconnect(root, 'claude'), /\.mcp\.json/);
});

// cha.cleanup.keep changed: only CHA's own env.CHA_CLEANUP_KEEP changes, never the rest of the user's file.
const files = (root: string) => ({ copilot: path.join(root, '.vscode', 'mcp.json'), claude: path.join(root, '.mcp.json') });
function connected(root: string, cha: object) {
  fs.mkdirSync(path.join(root, '.vscode'));
  fs.writeFileSync(files(root).copilot, JSON.stringify({ servers: { cha, o: { command: 'x' } } }));
  fs.writeFileSync(files(root).claude, JSON.stringify({ mcpServers: { cha, o: { command: 'x' } } }));
}

test('updateKeep with the same keep list writes nothing', () => {
  const root = tempWorkspace();
  connected(root, { type: 'stdio', command: 'node', args: ['s.js'], env: { CHA_CLEANUP_KEEP: '["a"]' } });
  const before = { copilot: fs.readFileSync(files(root).copilot, 'utf8'), claude: fs.readFileSync(files(root).claude, 'utf8') };
  for (const who of ['copilot', 'claude'] as const) {
    assert.equal(updateKeep(root, who, ['a']), 'unchanged', who);
    assert.equal(fs.readFileSync(files(root)[who], 'utf8'), before[who], `${who}: not rewritten`);
  }
});

test('updateKeep changes only env.CHA_CLEANUP_KEEP and keeps the user\'s args, env and other servers', () => {
  const root = tempWorkspace();
  const mine = { type: 'stdio', command: 'node', args: ['s.js', '--my-flag'], env: { FOO: '1', CHA_CLEANUP_KEEP: '[]' }, cwd: '/w' };
  connected(root, mine);
  for (const who of ['copilot', 'claude'] as const) {
    assert.equal(updateKeep(root, who, ['cha-candidate:mine']), 'written', who);
    const j = JSON.parse(fs.readFileSync(files(root)[who], 'utf8'));
    const servers = who === 'copilot' ? j.servers : j.mcpServers;
    assert.deepEqual(servers.cha, { ...mine, env: { FOO: '1', CHA_CLEANUP_KEEP: '["cha-candidate:mine"]' } }, who);
    assert.deepEqual(servers.o, { command: 'x' }, who);
  }
});

test('updateKeep leaves a commented mcp.json untouched and says so', () => {
  const root = tempWorkspace();
  fs.mkdirSync(path.join(root, '.vscode'));
  const text = '{\n  // my servers\n  "servers": {\n    "cha": { "command": "node", "args": ["s.js"], "env": { "CHA_CLEANUP_KEEP": "[]" } },\n  },\n}\n';
  fs.writeFileSync(files(root).copilot, text);
  assert.equal(updateKeep(root, 'copilot', ['x']), 'has-comments');
  assert.equal(fs.readFileSync(files(root).copilot, 'utf8'), text);
});

test('updateKeep does nothing when CHA is not connected', () => {
  const root = tempWorkspace();
  assert.equal(updateKeep(root, 'claude', ['x']), 'unchanged');
  assert.equal(fs.existsSync(files(root).claude), false);
});

test('a commented mcp.json with trailing commas is read; disconnect removes cha', () => {
  const root = tempWorkspace();
  fs.mkdirSync(path.join(root, '.vscode'));
  const f = path.join(root, '.vscode', 'mcp.json');
  fs.writeFileSync(f, '{\n  // mine\n  "servers": {\n    "cha": { "command": "node", "args": ["a//b"], },\n    /* x */ "o": { "command": "x" },\n  },\n}\n');
  assert.equal(connections(root).copilot, true);
  disconnect(root, 'copilot');
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { servers: { o: { command: 'x' } } });
});
