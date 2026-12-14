// Builds a self-contained local .vsix: bundled extension + bundled MCP server + knowledge pack.
// Local packaging only — nothing is published.
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const esbuild = require('esbuild');

const ext = path.join(__dirname, '..');
const repo = path.join(ext, '..', '..');
const common = { bundle: true, platform: 'node', target: 'node20', format: 'cjs', logLevel: 'warning', legalComments: 'none' };

esbuild.buildSync({ ...common, entryPoints: [path.join(ext, 'src', 'extension.ts')], outfile: path.join(ext, 'dist', 'extension.js'), external: ['vscode'] });
esbuild.buildSync({ ...common, entryPoints: [path.join(repo, 'packages', 'mcp-server', 'bin', 'cha-mcp-server.cjs')], outfile: path.join(ext, 'mcp', 'cha-mcp-server.js') });

// Knowledge pack: workload profiles + hardening rules, found next to the bundles at runtime.
fs.rmSync(path.join(ext, 'knowledge'), { recursive: true, force: true });
fs.cpSync(path.join(repo, 'packages', 'core', 'knowledge'), path.join(ext, 'knowledge'), { recursive: true });
// vsce looks for the licence next to the extension's package.json.
fs.copyFileSync(path.join(repo, 'LICENSE'), path.join(ext, 'LICENSE'));

const vsce = path.join(repo, 'node_modules', '@vscode', 'vsce', 'vsce');
execFileSync(process.execPath, [vsce, 'package', '--no-dependencies', '--out', path.join(ext, 'cha.vsix')], { cwd: ext, stdio: 'inherit' });
