import fs from 'fs';
import path from 'path';

export interface McpServerEntry {
  type: 'stdio';
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface McpConfig {
  servers: Record<string, McpServerEntry>;
}

/** cha.cleanup.keep for the MCP server's automatic cleanup; without it the server never cleans up. */
const keepEnv = (keep?: string[]) => keep ? { env: { CHA_CLEANUP_KEEP: JSON.stringify(keep) } } : {};

export function buildMcpConfig(serverScriptPath: string, keep?: string[]): McpConfig {
  return {
    servers: {
      cha: {
        type: 'stdio',
        command: 'node',
        args: [serverScriptPath],
        ...keepEnv(keep)
      }
    }
  };
}

function configPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vscode', 'mcp.json');
}

// Claude Code reads project MCP servers from .mcp.json at the workspace root ({ mcpServers: {...} }).
const claudePath = (root: string) => path.join(root, '.mcp.json');

// VS Code's mcp.json is JSONC: strip comments and trailing commas (strings are left alone).
const COMMENTS = /("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const TRAILING_COMMAS = /("(?:\\.|[^"\\])*")|,(\s*[}\]])/g;
function parseJsonc(text: string): any {
  return JSON.parse(text.replace(COMMENTS, (_m, s) => s ?? '').replace(TRAILING_COMMAS, (_m, s, close) => s ?? close));
}

/** null when the file does not exist; throws an Error naming the file when it exists but cannot be read or parsed. */
function readJson(file: string): Record<string, any> | null {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e: any) {
    if (e?.code === 'ENOENT') return null;
    throw new Error(`CHA could not read ${file}: ${e?.message ?? e}`);
  }
  try {
    const j = parseJsonc(text);
    if (j && typeof j === 'object' && !Array.isArray(j)) return j;
  } catch { /* fall through */ }
  throw new Error(`CHA could not parse ${file} (not valid JSON); fix or remove it, then try again.`);
}

export function readMcpConfig(workspaceRoot: string): McpConfig | null {
  try { return readJson(configPath(workspaceRoot)) as McpConfig | null; } catch { return null; }
}

export function writeMcpConfig(workspaceRoot: string, config: McpConfig): void {
  const existing = readJson(configPath(workspaceRoot)) ?? {};
  const merged = { ...existing, servers: { ...(existing.servers ?? {}), ...config.servers } };
  fs.mkdirSync(path.join(workspaceRoot, '.vscode'), { recursive: true });
  fs.writeFileSync(configPath(workspaceRoot), JSON.stringify(merged, null, 2) + '\n');
}

export function writeClaudeConfig(workspaceRoot: string, serverScriptPath: string, keep?: string[]): void {
  const existing = readJson(claudePath(workspaceRoot)) ?? {};
  const merged = { ...existing, mcpServers: { ...(existing.mcpServers ?? {}), cha: { type: 'stdio', command: 'node', args: [serverScriptPath], ...keepEnv(keep) } } };
  fs.writeFileSync(claudePath(workspaceRoot), JSON.stringify(merged, null, 2) + '\n');
}

/** Which AI assistants have CHA's MCP server registered for this workspace. */
export function connections(workspaceRoot: string): { copilot: boolean; claude: boolean } {
  let claude = false;
  try { claude = !!readJson(claudePath(workspaceRoot))?.mcpServers?.cha; } catch { /* unreadable: show as not connected */ }
  return { copilot: !!readMcpConfig(workspaceRoot)?.servers?.cha, claude };
}

export type Assistant = 'copilot' | 'claude';

/** The MCP server to register: the packaged bundle, except in a dev session (F5), where a bundle left by an earlier package would be stale. */
export function serverScript(extensionPath: string, dev: boolean, exists: (f: string) => boolean = fs.existsSync): string {
  const bundled = path.join(extensionPath, 'mcp', 'cha-mcp-server.js');
  return !dev && exists(bundled) ? bundled : path.join(extensionPath, '..', 'mcp-server', 'bin', 'cha-mcp-server.cjs');
}

export function connect(root: string, who: Assistant, serverScript: string, keep?: string[]): void {
  if (who === 'copilot') writeMcpConfig(root, buildMcpConfig(serverScript, keep));
  else writeClaudeConfig(root, serverScript, keep);
}

/**
 * cha.cleanup.keep changed: sets only env.CHA_CLEANUP_KEEP of CHA's own entry; the user's args, env and other servers stay. No write when
 * CHA is not connected or the value is the same. A file with comments or trailing commas is left as it is ('has-comments'): rewriting it would
 * lose them. Throws if the file is unreadable.
 */
export function updateKeep(root: string, who: Assistant, keep: string[]): 'written' | 'unchanged' | 'has-comments' {
  const file = who === 'copilot' ? configPath(root) : claudePath(root), key = who === 'copilot' ? 'servers' : 'mcpServers';
  const cha = readJson(file)?.[key]?.cha;
  const value = JSON.stringify(keep);
  if (!cha || cha.env?.CHA_CLEANUP_KEEP === value) return 'unchanged';
  let j: any;
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return 'has-comments'; }   // valid JSONC, not plain JSON
  const entry = j[key].cha;
  entry.env = { ...entry.env, CHA_CLEANUP_KEEP: value };
  fs.writeFileSync(file, JSON.stringify(j, null, 2) + '\n');
  return 'written';
}

/** Removes only the `cha` entry; deletes the file when nothing else (servers or other keys) is left. Throws if the file is unreadable. */
export function disconnect(root: string, who: Assistant): void {
  const file = who === 'copilot' ? configPath(root) : claudePath(root);
  const key = who === 'copilot' ? 'servers' : 'mcpServers';
  const j = readJson(file);
  if (!j?.[key]?.cha) return;
  delete j[key].cha;
  if (Object.keys(j[key]).length === 0) delete j[key];
  if (Object.keys(j).length === 0) fs.rmSync(file);
  else fs.writeFileSync(file, JSON.stringify(j, null, 2) + '\n');
}
