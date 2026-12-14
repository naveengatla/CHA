import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { overview, status, load, textHash, DockerfileOverview, Status, DecisionRecord } from '@cha/core';
import { row, details, decisionRows, DecisionRow } from './rows';
import { connections } from './mcp-config';
import { settingRows, SettingRow } from './settings';

/** `notes`: lines shown above the decision rows (decisions CHA could not read, a file edited since CHA wrote it). */
export type DockerfileNode = { kind: 'dockerfile'; o: DockerfileOverview; st?: Status; rows?: DecisionRow[]; notes?: string[] };
/** One recommendation (or an "all remaining" / Check it row) of one Dockerfile. */
export type DecisionNode = { kind: 'decision'; dockerfile: string; r: DecisionRow };
type Node = DockerfileNode | DecisionNode | { kind: 'detail'; text: string };

async function withDecisions(root: string, o: DockerfileOverview): Promise<DockerfileNode> {
  if (o.error) return { kind: 'dockerfile', o };
  let rec: DecisionRecord | undefined;
  try {
    const text = fs.readFileSync(path.join(root, o.dockerfile), 'utf8');
    rec = load(root, o.dockerfile);
    // status() shows the record's view; a hand edit is only caught when the next decision is made.
    const notes = rec && textHash(text) !== rec.written ? ['You changed this Dockerfile since CHA last wrote it. The next decision asks first.'] : [];
    const st = await status(root, o.dockerfile, text);
    return { kind: 'dockerfile', o, st, rows: decisionRows(st), notes };
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    // No status() to give fixes and score: overview's own Quick run gives them (rare, so the whole overview is fine).
    o = (await overview(root).catch(() => [])).find(x => x.dockerfile === o.dockerfile) ?? o;
    // The accepted Deep run is gone: still offer Reject, which needs nothing from the run.
    const rows = rec?.deep?.decision === 'accepted' ? decisionRows({ items: [{ key: 'deep', title: "Use Deep's verified recommendation", reason: why, applied: true, decision: 'accepted' }],
      undecided: 0, green: false, notVerified: false, olderDeep: false }) : [];
    return { kind: 'dockerfile', o, rows, notes: [`CHA could not read its decisions: ${why}`] };
  }
}

const ICON = {
  ok: new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('testing.iconPassed')),
  warn: new vscode.ThemeIcon('warning', new vscode.ThemeColor('editorWarning.foreground')),
  error: new vscode.ThemeIcon('error', new vscode.ThemeColor('errorForeground')),
  busy: new vscode.ThemeIcon('sync~spin'),
};

/** Every Dockerfile in the workspace at a glance (static read + offline rules: instant, no Docker). */
export class DockerfilesView implements vscode.TreeDataProvider<Node> {
  private changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  constructor(private root: () => string | null, private running: Map<string, string>) {}
  refresh() { this.changed.fire(); }

  getTreeItem(n: Node): vscode.TreeItem {
    if (n.kind === 'detail') {
      const t = new vscode.TreeItem(n.text);
      t.iconPath = new vscode.ThemeIcon('info');
      return t;
    }
    if (n.kind === 'decision') {
      const t = new vscode.TreeItem(n.r.label);
      t.description = n.r.description;
      t.tooltip = n.r.tooltip;
      // Inline Accept / Reject buttons (package.json menus match these words).
      t.contextValue = n.r.actions.map(a => `can-${a}`).join(' ') || undefined;
      if (n.r.command) {
        t.command = { command: n.r.command, title: n.r.label, arguments: [n] };
        t.iconPath = new vscode.ThemeIcon(n.r.command === 'cha.checkIt' ? 'beaker' : n.r.command === 'cha.acceptAll' ? 'check-all' : 'close-all');
      }
      return t;
    }
    const r = row(n.o, this.running.get(n.o.dockerfile), n.st);
    const t = new vscode.TreeItem(r.label, vscode.TreeItemCollapsibleState.Collapsed);
    t.id = n.o.dockerfile;
    t.description = r.description;
    t.tooltip = r.tooltip;
    t.iconPath = ICON[r.level];
    t.contextValue = 'dockerfile';
    const root = this.root();
    if (root) t.command = { command: 'vscode.open', title: 'Open', arguments: [vscode.Uri.file(path.join(root, n.o.dockerfile))] };
    return t;
  }

  async getChildren(n?: Node): Promise<Node[]> {
    if (n) return n.kind === 'dockerfile' ? [
      ...(n.notes ?? []).map(text => ({ kind: 'detail' as const, text })),
      ...(n.rows ?? []).map(r => ({ kind: 'decision' as const, dockerfile: n.o.dockerfile, r })),
      ...details(n.o).map(text => ({ kind: 'detail' as const, text })),
    ] : [];
    const root = this.root();
    if (!root) return [];
    // status() gives each row's decisions and score, so overview skips its own Quick run.
    try { return await Promise.all((await overview(root, undefined, { fast: false })).map(o => withDecisions(root, o))); }
    catch (e) { return [{ kind: 'detail', text: `CHA could not read this folder: ${e instanceof Error ? e.message : String(e)}` }]; }
  }
}

/** Whether the Copilot and Claude Code chats can use CHA's tools here; a click turns it on or off. Not the AI that Deep harden asks (Settings). */
export class AssistantsView implements vscode.TreeDataProvider<string> {
  private changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  constructor(private root: () => string | null) {}
  refresh() { this.changed.fire(); }

  getTreeItem(name: string): vscode.TreeItem {
    const root = this.root();
    const c = root ? connections(root) : { copilot: false, claude: false };
    const on = name === 'GitHub Copilot' ? c.copilot : c.claude;
    const t = new vscode.TreeItem(name);
    t.description = on ? 'can use CHA - click to turn off' : 'off - click to let it use CHA';
    t.tooltip = on ? `When you chat with ${name} in this folder, it can use CHA's tools and hardening knowledge. Click to turn off.` : `Let ${name} use CHA's tools when you chat with it about Dockerfiles in this folder (adds CHA's MCP server). Deep harden does not need this: its AI is under Settings.`;
    t.iconPath = new vscode.ThemeIcon(on ? 'check' : 'plug');
    const who = name === 'GitHub Copilot' ? 'copilot' : 'claude';
    t.command = on ? { command: 'cha.disconnectAssistant', title: 'Disconnect', arguments: [who] } : { command: 'cha.connectAssistant', title: 'Connect', arguments: [who] };
    return t;
  }

  getChildren(n?: string): string[] { return n || !this.root() ? [] : ['GitHub Copilot', 'Claude Code']; }
}

/** CHA's settings at a glance; a click toggles, picks or asks for the new value. */
export class SettingsView implements vscode.TreeDataProvider<SettingRow> {
  private changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  constructor(private apiKeySet: () => Promise<boolean>) {}
  refresh() { this.changed.fire(); }

  getTreeItem(r: SettingRow): vscode.TreeItem {
    const t = new vscode.TreeItem(r.label);
    t.description = r.value;
    t.tooltip = r.tooltip;
    if (r.kind === 'info') { t.iconPath = new vscode.ThemeIcon('clock'); return t; }
    t.iconPath = new vscode.ThemeIcon(r.kind === 'bool' ? (r.value.startsWith('on') ? 'pass-filled' : 'circle-large-outline') : r.kind === 'command' ? (r.command === 'cha.setApiKey' ? 'key' : r.command === 'cha.chooseAgent' || r.command === 'cha.chooseModel' ? 'sparkle' : r.label.startsWith('All') ? 'gear' : 'list-unordered') : 'edit');
    t.command = r.kind === 'command' ? { command: r.command!, title: r.label } : { command: 'cha.editSetting', title: 'Change', arguments: [r] };
    return t;
  }

  async getChildren(r?: SettingRow): Promise<SettingRow[]> {
    if (r) return [];
    const c = vscode.workspace.getConfiguration('cha');
    return settingRows(k => c.get(k), await this.apiKeySet(), k => c.inspect(k)?.workspaceValue !== undefined);
  }
}
