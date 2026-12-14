/** Quick harden in the editor: offline findings as diagnostics, one-click line fixes, all line fixes of one file. */
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { readProject, fast, fastInput, lineFixes, applyLineFixes, resolveLineFixes, resolveDigest, load, save, decideAndRebuild, Change } from '@cha/core';
import { diagnosticsFor, editorChanges, clickedFix, minimalEdit, decideLineFixes, ownRoot, Finding } from './fixplan';
import { userDockerfile } from './rows';

/** Same glob as the sidebar's Dockerfile watcher. */
export const DOCKERFILE_GLOB = '**/*[Dd]ockerfile*';
const SELECTOR: vscode.DocumentSelector = { scheme: 'file', pattern: DOCKERFILE_GLOB };
const SEVERITY = { warning: vscode.DiagnosticSeverity.Warning, info: vscode.DiagnosticSeverity.Information, hint: vscode.DiagnosticSeverity.Hint };

// The Dockerfile's own workspace folder: in a multi-root workspace its record and its decide() live there, not in the first folder.
const own = (uri: vscode.Uri) => ownRoot(uri.fsPath, (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath));
const rootOf = (uri: vscode.Uri) => own(uri).root;
const relOf = (uri: vscode.Uri) => own(uri).rel;

/** Offline Quick on a Dockerfile's text (the same call as the sidebar), plus its line fixes with digest pins waiting for a lookup. */
async function changesFor(root: string, dockerfile: string, text: string): Promise<{ changes: Change[]; fromLine: number }> {
  const p = readProject({ root, dockerfile, text });
  const input = fastInput(p);
  const r = await fast(input, { preferDistroless: false, quick: true }, async () => null);
  const last = p.dockerfile.stages[p.dockerfile.stages.length - 1];
  let decided = {};
  try { decided = load(root, dockerfile)?.changes ?? {}; } catch { /* unreadable record: the sidebar reports it */ }
  return { changes: editorChanges(lineFixes(input), r.changes, decided), fromLine: last.instructions.find(i => i.keyword === 'FROM')?.line ?? 0 };
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const count = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/** Cached digest lookups: one registry call per image per Fix all. */
function lookups() {
  const seen = new Map<string, Promise<string | null>>();
  const resolve = (ref: string) => { if (!seen.has(ref)) seen.set(ref, resolveDigest(ref)); return seen.get(ref)!; };
  const failed = async () => (await Promise.all([...seen].map(async ([ref, d]) => (await d) ? null : ref))).filter((r): r is string => !!r);
  return { resolve, failed };
}

/** Rewrites the open buffer (undoable, works on unsaved edits) with the given line fixes of that exact version. */
async function editBuffer(doc: vscode.TextDocument, version: number, fixes: Change[], lookedUp: boolean): Promise<boolean> {
  if (doc.version !== version) {
    vscode.window.showWarningMessage(`CHA: ${path.basename(doc.uri.fsPath)} changed ${lookedUp ? 'while CHA was looking up the digest' : 'since CHA checked it'}; nothing changed. Try again.`);
    return false;
  }
  const before = doc.getText(), e = minimalEdit(before, applyLineFixes(before, fixes));
  const edit = new vscode.WorkspaceEdit();
  edit.replace(doc.uri, new vscode.Range(doc.positionAt(e.start), doc.positionAt(e.end)), e.text);
  return vscode.workspace.applyEdit(edit);
}

type Decide = (root: string, dockerfile: string, change: Parameters<typeof decideAndRebuild>[3]) => Promise<boolean>;
/** Decisions are kept for this Dockerfile (an unreadable record counts: decide() then reports it). */
const hasRecord = (root: string, rel: string) => { try { return !!load(root, rel); } catch { return true; } };

/** `decide`: a line fix on a Dockerfile with decisions is recorded as accepted and written through the record, so its row and the file agree. */
export function registerDiagnostics(context: vscode.ExtensionContext, decide: Decide) {
  const collection = vscode.languages.createDiagnosticCollection('CHA');
  /** uri → the findings shown, and the document version they were computed for. */
  const shown = new Map<string, { version: number; findings: Finding[] }>();
  const timers = new Map<string, NodeJS.Timeout>();
  const enabled = () => vscode.workspace.getConfiguration('cha').get<boolean>('quick.inlineDiagnostics', true);
  const isDockerfile = (doc: vscode.TextDocument) => doc.uri.scheme === 'file' && userDockerfile(doc.uri.fsPath);

  const clear = (uri: vscode.Uri) => { collection.delete(uri); shown.delete(uri.toString()); };
  async function refresh(doc: vscode.TextDocument) {
    if (!isDockerfile(doc)) return;
    if (!enabled()) { clear(doc.uri); return; }
    const version = doc.version;
    let findings: Finding[];
    try {
      const { changes, fromLine } = await changesFor(rootOf(doc.uri), relOf(doc.uri), doc.getText());
      findings = diagnosticsFor(changes, fromLine);
    } catch { findings = []; }   // not a Dockerfile CHA can read (no FROM yet, mid-edit): no squiggles
    if (doc.version !== version || doc.isClosed) return;   // a newer refresh follows
    if (!enabled()) { clear(doc.uri); return; }   // turned off while Quick ran
    shown.set(doc.uri.toString(), { version, findings });
    collection.set(doc.uri, findings.map(f => {
      const end = Math.min(f.endLine, doc.lineCount - 1), start = Math.min(f.line, end);
      const d = new vscode.Diagnostic(new vscode.Range(start, 0, end, doc.lineAt(end).text.length), f.message, SEVERITY[f.severity]);
      d.source = 'CHA';
      d.code = f.change.rule;
      return d;
    }));
  }
  const later = (doc: vscode.TextDocument) => {
    const k = doc.uri.toString();
    clearTimeout(timers.get(k));
    timers.set(k, setTimeout(() => { timers.delete(k); void refresh(doc); }, 500));
  };

  /** Line fixes through the record: digests it lacks are looked up and stored first; a pin that cannot be looked up is not decided. */
  function viaRecord(root: string, rel: string, fixes: Change[], resolve: (ref: string) => Promise<string | null>) {
    let stored: Record<string, string> = {};
    try { stored = load(root, rel)?.pins ?? {}; } catch { /* unreadable record: decide() reports it */ }
    return decideLineFixes(fixes, stored, resolve,
      pins => { const rec = load(root, rel); if (rec) save(root, { ...rec, pins: { ...rec.pins, ...pins } }); },
      keys => decide(root, rel, { keys, decision: 'accepted' }));
  }

  async function applyLineFix(uri: vscode.Uri, version: number, change: Change) {
    if (change.key && hasRecord(rootOf(uri), relOf(uri))) {
      const r = await viaRecord(rootOf(uri), relOf(uri), [change], ref => resolveDigest(ref));
      if (r?.failed.length) vscode.window.showWarningMessage(`CHA: could not look up ${r.failed[0]}; nothing changed`);
      return;
    }
    const doc = await vscode.workspace.openTextDocument(uri);
    const r = await clickedFix(change, ref => resolveDigest(ref));
    if ('error' in r) { vscode.window.showWarningMessage(r.error); return; }
    await editBuffer(doc, version, [{ ...change, fix: r.fix }], !!change.fix?.lookup);
  }

  async function fixFileLines(uri?: vscode.Uri) {
    const doc = uri ? await vscode.workspace.openTextDocument(uri) : vscode.window.activeTextEditor?.document;
    if (!doc || !isDockerfile(doc)) return;
    const version = doc.version;
    let fixes: Change[];
    try { fixes = (await changesFor(rootOf(doc.uri), relOf(doc.uri), doc.getText())).changes.filter(c => c.fix); }
    catch (e) { vscode.window.showErrorMessage(`CHA: ${message(e)}`); return; }
    if (!fixes.length) { vscode.window.showInformationMessage(`CHA: no line fixes in ${path.basename(doc.uri.fsPath)}.`); return; }
    const l = lookups();
    let done: Change[], failed: string[];
    if (hasRecord(rootOf(doc.uri), relOf(doc.uri))) {
      const r = await viaRecord(rootOf(doc.uri), relOf(doc.uri), fixes, l.resolve);
      if (!r) return;   // decide() said why
      ({ written: done, failed } = r);
    } else {
      done = await resolveLineFixes(fixes, l.resolve); failed = await l.failed();
      if (done.length && !await editBuffer(doc, version, done, fixes.some(c => c.fix?.lookup))) return;
    }
    vscode.window.showInformationMessage(`CHA: applied ${count(done.length, 'line fix', 'line fixes')}.${failed.length ? ` Could not look up ${failed.join(', ')}; ${failed.length > 1 ? 'those pins were' : 'that pin was'} not written.` : ''}`);
  }

  const actions: vscode.CodeActionProvider = {
    provideCodeActions(doc, range) {
      const s = shown.get(doc.uri.toString());
      if (!s || s.version !== doc.version) return [];
      const here = s.findings.filter(f => f.line <= range.end.line && f.endLine >= range.start.line);
      const out: vscode.CodeAction[] = [];
      for (const f of here.filter(f => f.kind === 'line')) {
        const a = new vscode.CodeAction(`CHA: ${f.change.title}`, vscode.CodeActionKind.QuickFix);
        a.command = { command: 'cha.applyLineFix', title: a.title, arguments: [doc.uri, s.version, f.change] };
        out.push(a);
      }
      if (here.some(f => f.kind !== 'line')) {
        const a = new vscode.CodeAction('CHA: Apply Quick harden…', vscode.CodeActionKind.QuickFix);
        a.command = { command: 'cha.quickHarden', title: a.title, arguments: [{ o: { dockerfile: relOf(doc.uri) }, root: rootOf(doc.uri) }] };
        out.push(a);
      }
      if (s.findings.some(f => f.kind === 'line')) {
        const a = new vscode.CodeAction('CHA: Fix all line issues in this file', vscode.CodeActionKind.QuickFix);
        a.command = { command: 'cha.fixFileLines', title: a.title, arguments: [doc.uri] };
        out.push(a);
      }
      return out;
    },
  };

  // A decision changes which line fixes are shown, even when the file stays the same.
  const decisions = vscode.workspace.createFileSystemWatcher('**/.cha/decisions/*.json');
  const all = () => { for (const d of vscode.workspace.textDocuments) void refresh(d); };
  decisions.onDidCreate(all); decisions.onDidChange(all); decisions.onDidDelete(all);
  context.subscriptions.push(
    decisions,
    collection,
    vscode.languages.registerCodeActionsProvider(SELECTOR, actions, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
    vscode.workspace.onDidOpenTextDocument(d => void refresh(d)),
    vscode.workspace.onDidSaveTextDocument(d => void refresh(d)),
    vscode.workspace.onDidChangeTextDocument(e => { if (isDockerfile(e.document)) later(e.document); }),
    vscode.workspace.onDidCloseTextDocument(d => clear(d.uri)),
    vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('cha.quick.inlineDiagnostics')) for (const d of vscode.workspace.textDocuments) void refresh(d); }),
    vscode.commands.registerCommand('cha.applyLineFix', applyLineFix),
    vscode.commands.registerCommand('cha.fixFileLines', fixFileLines),
    { dispose: () => timers.forEach(t => clearTimeout(t)) },
  );
  for (const d of vscode.workspace.textDocuments) void refresh(d);
}
