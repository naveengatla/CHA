import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import {
  readProject, fast, fastInput, formatFast, runtimeSnippet, quickRuntimeOpts, findDockerfiles, thorough, estimate, dhiReachable,
  anthropicBackend, googleBackend, nvidiaBackend, cliBackend, agentState, AiBackend, CandidateSpec, decideAndRebuild, adoptCurrent, load, save, Decision,
  planCleanup, gatherCleanup, removeCleanup, mb, run, setLog, status,
} from '@cha/core';
import { connect, disconnect, connections, updateKeep, serverScript, Assistant } from './mcp-config';
import { sidebarCares, debounce, openRows, decidedAllMessage } from './rows';
import { DockerfilesView, AssistantsView, SettingsView, DockerfileNode, DecisionNode } from './tree';
import { SettingRow, toggled, healthPathProblem, agentLabel, modelFor, migratedAgent, lostAi, PROVIDERS, PROVIDER_NAMES, PROVIDER_MODELS, CLAUDE_MODELS } from './settings';
import { progressText, percentDone, editorModel, deepTitle, Step } from './progress';
import { registerDiagnostics, DOCKERFILE_GLOB } from './diagnostics';
import { minimalEdit, proposalKeys } from './fixplan';

let statusBarItem: vscode.StatusBarItem;
let output: vscode.OutputChannel;
let dockerfilesView: DockerfilesView;
let assistantsView: AssistantsView;
let settingsView: SettingsView;
/** Dockerfile → what CHA is running on it. A second click never starts a second build/scan of the same Dockerfile. */
const running = new Map<string, string>();

function alreadyRunning(dockerfile: string): boolean {
  const busy = running.get(dockerfile);
  if (busy) vscode.window.showInformationMessage(`CHA: ${busy} is already running on ${dockerfile}. Use Cancel in its progress popup to stop it.`);
  return !!busy;
}

async function exclusive<T>(dockerfile: string, what: string, work: () => PromiseLike<T>): Promise<T | undefined> {
  if (alreadyRunning(dockerfile)) return undefined;
  running.set(dockerfile, what);
  dockerfilesView.refresh();
  try { return await work(); } finally { running.delete(dockerfile); dockerfilesView.refresh(); }
}
const PROPOSED_SCHEME = 'cha-proposed';
/** Proposed-scheme URI → the proposal shown there: Quick's or Deep's, for which Dockerfile, made from which text. */
const proposals = new Map<string, { text: string; root: string; dockerfile: string; kind: 'quick' | 'deep'; /** Quick: the changes its diff shows. */ keys: string[]; analysedText: string; /** Deep: the run shown. */ run?: string }>();
let proposalCount = 0;

const cfg = () => vscode.workspace.getConfiguration('cha');

/**
 * Deep harden in a progress popup: time so far, step of how many, and a Cancel button.
 * Cancel stops the run; CHA still removes the images and containers it made.
 */
function withRun<T>(title: string, work: (progress: (m: string, at?: Step) => void, signal: AbortSignal) => Promise<T>): Thenable<T | undefined> {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, async (p, token) => {
    const ac = new AbortController();
    const t0 = Date.now();
    let last = 'Starting', at: Step | undefined, pct = 0;
    const show = (increment?: number) => p.report({ message: ac.signal.aborted ? 'Cancelling: removing what CHA built…' : progressText(Date.now() - t0, last, at), increment });
    token.onCancellationRequested(() => { ac.abort(); show(); });
    const timer = setInterval(() => show(), 1000);
    try {
      return await work((m, step) => { last = m; at = step; const now = percentDone(step, pct); show(now - pct || undefined); pct = now; }, ac.signal);
    } catch (e) {
      if (!ac.signal.aborted) throw e;
      vscode.window.showInformationMessage(`CHA: ${title} cancelled after ${progressText(Date.now() - t0, '').split(' ·')[0]}. The images and containers it made were removed.`);
      return undefined;
    } finally { clearInterval(timer); }
  });
}
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function workspaceRoot(): string | null {
  const folders = vscode.workspace.workspaceFolders;
  return folders && folders.length > 0 ? folders[0].uri.fsPath : null;
}

function updateStatusBar(root: string | null) {
  if (!root) { statusBarItem.text = 'CHA: no workspace'; return; }
  const c = connections(root);
  statusBarItem.text = 'CHA';
  const chats = [c.copilot && NAMES.copilot, c.claude && NAMES.claude].filter(Boolean).join(' and ');
  statusBarItem.tooltip = `Open CHA. ${chats ? `${chats} can use CHA in chat.` : 'No AI chat uses CHA yet.'}`;
  statusBarItem.command = 'workbench.view.extension.cha';
}

/** Which Dockerfile? Ask only when there is more than one. */
async function pickDockerfile(root: string): Promise<string | undefined> {
  const found = findDockerfiles(root);
  if (found.length === 0) { vscode.window.showErrorMessage('CHA: no Dockerfile found in this folder.'); return undefined; }
  if (found.length === 1) return found[0];
  return vscode.window.showQuickPick(found, { placeHolder: 'Which Dockerfile should CHA look at?' });
}

/** The chosen AI agent (cha.ai.agent) with its model. Off unless the user allowed AI help (cha.ai.allowExternal). */
async function aiBackend(context: vscode.ExtensionContext): Promise<AiBackend | undefined> {
  if (!cfg().get<boolean>('ai.allowExternal', false)) return undefined;
  const agent = cfg().get<string>('ai.agent', 'off');
  const model = modelFor(agent, cfg().get<string>('ai.model', ''), cfg().get<string>('ai.provider', 'anthropic'));
  // Every agent is named by agentLabel, so the progress popup and the sidebar's AI agent row say the same.
  if (agent === 'claude-code') return { ...cliBackend('claude-code', model), name: agentLabel(agent, model, '') };
  if (agent === 'api-key') {
    const provider = cfg().get<string>('ai.provider', 'anthropic');
    const apiKey = await context.secrets.get(`cha.ai.key.${provider}`);
    if (!apiKey) return undefined;
    const o = { apiKey, model };
    const b = provider === 'google' ? googleBackend(o) : provider === 'nvidia' ? nvidiaBackend(o) : anthropicBackend(o);
    return { ...b, name: agentLabel(agent, model, provider) };
  }
  if (agent === 'copilot-vscode') {
    const m = editorModel(await vscode.lm.selectChatModels(), model || undefined);
    if (m) {
      return {
        name: agentLabel(agent, m.name, ''),
        async ask(system, user, signal) {
          // Cancel in the progress popup stops the model request too.
          const cts = new vscode.CancellationTokenSource();
          const stop = () => cts.cancel();
          signal?.addEventListener('abort', stop, { once: true });
          if (signal?.aborted) cts.cancel();
          try {
            // The VS Code LM API has no system role: the rules go first in the user message.
            const r = await m.sendRequest([vscode.LanguageModelChatMessage.User(`${system}\n\n${user}`)], {}, cts.token);
            let text = '';
            for await (const part of r.text) text += part;
            return text;
          } finally { signal?.removeEventListener('abort', stop); cts.dispose(); }
        },
      };
    }
  }
  return undefined;
}

/** Machine-scoped settings: a repo's .vscode/settings.json cannot turn AI on or pick the agent or model. */
const MACHINE = ['ai.agent', 'ai.model', 'ai.allowExternal'];
/** Where a CHA setting is stored: this workspace when it is already set there (never for machine-scoped ones), otherwise the user's settings. */
const target = (key: string) => !MACHINE.includes(key) && cfg().inspect(key)?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;

/** Asks once before AI help is turned on: what is sent, and where it is logged. */
async function consentToAi(): Promise<boolean> {
  const ok = await vscode.window.showWarningMessage('Turn on AI help? CHA will send your Dockerfile, manifest files (package.json, requirements.txt…), Python import lines, build errors and container log lines to the AI agent you chose. Values from the env file are masked. Every AI step is logged (Output panel, report, ai.log). Your source files are not sent as files. Build errors and container log lines can show parts of them, or of any file the app prints.', { modal: true }, 'Turn on');
  return ok === 'Turn on';
}

/** Asks which model of this agent to use; undefined when cancelled or there is none to pick. */
async function pickAgentModel(agent: string, provider: string): Promise<string | undefined> {
  let items: vscode.QuickPickItem[];
  if (agent === 'copilot-vscode') {
    const models = await vscode.lm.selectChatModels();
    if (!models.length) {
      const pick = await vscode.window.showWarningMessage("CHA: Copilot Chat isn't signed in. Sign in to GitHub in the Chat view, then try again.", 'Open Chat');
      if (pick) void vscode.commands.executeCommand('workbench.action.chat.open');
      return undefined;
    }
    items = models.map(m => ({ label: m.name, description: `${m.vendor} · ${m.family}` }));
  } else items = (agent === 'claude-code' ? CLAUDE_MODELS : PROVIDER_MODELS[provider] ?? []).map((m, i) => ({ label: m, description: i === 0 ? 'default' : '' }));
  return (await vscode.window.showQuickPick(items, { placeHolder: 'Which model should Deep harden ask?' }))?.label;
}

/** CHA: Choose AI model. Changes only the model of the agent already chosen; with none chosen, picks the agent first. */
async function chooseModelCommand(context: vscode.ExtensionContext) {
  const agent = cfg().get<string>('ai.agent', 'off'), provider = cfg().get<string>('ai.provider', 'anthropic');
  if (agent === 'off') return chooseAgentCommand(context);
  const model = await pickAgentModel(agent, provider);
  if (!model) return;
  await cfg().update('ai.model', model, target('ai.model'));
  vscode.window.showInformationMessage(`CHA: AI: ${agentLabel(agent, model, provider)}${cfg().get<boolean>('ai.allowExternal', false) ? '' : ' (AI help is off until you turn it on)'}.`);
}

/**
 * CHA: Choose AI agent. Pick an agent, check it is installed and signed in (a sign-in runs in a terminal, so CHA never sees the login),
 * pick a model, save. Copilot CLI is left out: none of its flags turn every tool off.
 */
async function chooseAgentCommand(context: vscode.ExtensionContext) {
  const [claude, models] = await Promise.all([agentState('claude-code'), vscode.lm.selectChatModels()]);
  const agent = (await vscode.window.showQuickPick([
    { label: 'Claude Code', description: claude === 'missing' ? 'not installed' : claude === 'logged-out' ? 'installed, not signed in' : 'installed, signed in', value: 'claude-code' },
    { label: 'Copilot (VS Code)', description: models.length ? `${models.length} models` : 'not signed in', value: 'copilot-vscode' },
    { label: 'API key', description: 'your own key for Anthropic, Google or NVIDIA', value: 'api-key' },
    { label: 'Off', description: 'no AI help', value: 'off' },
  ], { placeHolder: 'Which AI agent should Deep harden ask?' }))?.value;
  if (!agent) return;
  let provider: string | undefined;
  if (agent === 'claude-code') {
    if (claude === 'missing') {
      const pick = await vscode.window.showErrorMessage('CHA: this agent needs the Claude Code CLI (the claude command). Install it, then choose the agent again.', 'Open install page');
      if (pick) void vscode.env.openExternal(vscode.Uri.parse('https://code.claude.com/docs/en/setup'));
      return;
    }
    if (claude === 'logged-out') {
      vscode.window.createTerminal('CHA: Claude Code sign-in').sendText('claude auth login');
      vscode.window.showInformationMessage('CHA: Claude Code needs you signed in. Sign in in the terminal that opened, then choose the agent again.');
      return;
    }
  } else if (agent === 'api-key') {
    provider = (await vscode.window.showQuickPick(PROVIDERS.map(p => ({ label: PROVIDER_NAMES[p], value: p })), { placeHolder: 'Which provider is your key for?' }))?.value;
    if (!provider) return;
    const saved = !!(await context.secrets.get(`cha.ai.key.${provider}`));
    const key = await vscode.window.showInputBox({ prompt: `${PROVIDER_NAMES[provider]} API key (kept in VS Code's secret storage, never in files).${saved ? ' Leave empty to keep the saved key.' : ''}`, password: true });
    if (key === undefined || (!key && !saved)) return;
    if (key) await context.secrets.store(`cha.ai.key.${provider}`, key);
  }
  const model = agent === 'off' ? '' : await pickAgentModel(agent, provider ?? '');
  if (model === undefined) return;
  await cfg().update('ai.agent', agent, target('ai.agent'));
  await cfg().update('ai.model', model, target('ai.model'));
  if (provider) await cfg().update('ai.provider', provider, target('ai.provider'));
  if (agent !== 'off' && !cfg().get<boolean>('ai.allowExternal', false) && await consentToAi()) await cfg().update('ai.allowExternal', true, target('ai.allowExternal'));
  const label = agentLabel(agent, model, provider ?? '');
  vscode.window.showInformationMessage(agent === 'off' ? 'CHA: AI help is off.' : `CHA: AI: ${label}${cfg().get<boolean>('ai.allowExternal', false) ? '' : ' (AI help is off until you turn it on)'}.`);
  settingsView.refresh();
}

/** Settings from before agents existed: an explicitly set provider with a saved key becomes the api-key agent, vscode becomes Copilot. */
async function migrateAiSettings(context: vscode.ExtensionContext) {
  const a = cfg().inspect<string>('ai.agent'), p = cfg().inspect<string>('ai.provider');
  if (a?.globalValue !== undefined || a?.workspaceValue !== undefined) return;
  const provider = p?.workspaceValue ?? p?.globalValue;
  const keySaved = !!provider && !!(await context.secrets.get(`cha.ai.key.${provider}`));
  const agent = migratedAgent(provider, keySaved);
  if (!agent) {
    // ai.allowExternal is machine-scoped now, so VS Code may hide its workspace value: the folders' settings files are read too (for this notice only).
    const allow = cfg().inspect<boolean>('ai.allowExternal');
    const inFolder = (vscode.workspace.workspaceFolders ?? []).some(f => {
      try { return /"cha\.ai\.allowExternal"\s*:\s*true/.test(fs.readFileSync(path.join(f.uri.fsPath, '.vscode', 'settings.json'), 'utf8')); } catch { return false; }
    });
    if (!lostAi(provider, keySaved, { globalValue: allow?.globalValue, workspaceValue: allow?.workspaceValue ?? (inFolder || undefined) }) || context.globalState.get('cha.aiAgentNotice')) return;
    await context.globalState.update('cha.aiAgentNotice', true);
    const pick = await vscode.window.showInformationMessage("CHA AI help is now off until you choose an agent: run 'CHA: Choose AI agent'.", 'Choose AI agent');
    if (pick) void vscode.commands.executeCommand('cha.chooseAgent');
    return;
  }
  await cfg().update('ai.agent', agent, vscode.ConfigurationTarget.Global);
  // The old model setting named an editor model; an API key used CHA's default model.
  if (agent === 'api-key') await cfg().update('ai.model', undefined, target('ai.model'));
}

async function setApiKeyCommand(context: vscode.ExtensionContext) {
  const p = await vscode.window.showQuickPick([...PROVIDERS], { placeHolder: 'Which AI provider is this key for?' });
  if (!p) return;
  const key = await vscode.window.showInputBox({ prompt: `${p} API key (stored in VS Code's secret storage, never in files). Leave empty to remove it.`, password: true });
  if (key === undefined) return;
  if (key) await context.secrets.store(`cha.ai.key.${p}`, key);
  else await context.secrets.delete(`cha.ai.key.${p}`);
  vscode.window.showInformationMessage(key ? `CHA: ${p} key saved.` : `CHA: ${p} key removed.`);
  settingsView.refresh();
}

/** Sidebar Settings row clicked: flip a switch, pick a choice, or type a value. Stored where the setting already lives. */
async function editSettingCommand(r: SettingRow) {
  if (!r?.key) return;
  let value: unknown;
  if (r.kind === 'bool') value = toggled(r);
  else if (r.kind === 'choice') { value = await vscode.window.showQuickPick(r.choices ?? [], { placeHolder: r.tooltip }); if (value === undefined) return; }
  else {
    const current = cfg().get<string>(r.key, '');
    value = await vscode.window.showInputBox({ prompt: r.tooltip, value: current, validateInput: r.key === 'deep.healthPath' ? healthPathProblem : undefined });
    if (value === undefined) return;
  }
  if (r.key === 'ai.allowExternal' && value === true && !await consentToAi()) return;
  await cfg().update(r.key, value, target(r.key));
  if (r.key === 'deep.dhi' && value === true) void dhiUsable();
}

/** True unless DHI is on and Docker is not logged in to dhi.io; then warns (without waiting for an answer) and offers a login terminal. */
async function dhiUsable(): Promise<boolean> {
  if (await dhiReachable() !== 'login') return true;
  void vscode.window.showWarningMessage('Docker Hardened Images needs docker login dhi.io (free Docker account).', 'Log in now').then(pick => {
    if (pick === 'Log in now') vscode.window.createTerminal('CHA: docker login').sendText('docker login dhi.io');
  });
  return false;
}

const anyApiKey = async (context: vscode.ExtensionContext) => (await Promise.all(PROVIDERS.map(p => context.secrets.get(`cha.ai.key.${p}`)))).some(Boolean);

const COPY_RUNTIME = 'Copy runtime settings';
/** Copies the snippet, then asks again so Accept / Check it / Reject stay available. */
async function copyRuntime(text: string, question: string, buttons: string[]) {
  await vscode.env.clipboard.writeText(text);
  return vscode.window.showInformationMessage(`CHA: runtime settings copied. ${question}`, ...buttons, COPY_RUNTIME);
}

type DecideChange = Parameters<typeof decideAndRebuild>[3];
const MISMATCH = 'You changed the Dockerfile since CHA last wrote it. Use your version as the new starting point?';
const unsaved = (full: string) => vscode.workspace.textDocuments.find(d => d.uri.fsPath === vscode.Uri.file(full).fsPath)?.isDirty;

/**
 * Records one decision and rewrites the Dockerfile as original + accepted changes, in one undoable edit (Ctrl+Z), then saves it.
 * Refused while the file has unsaved edits; a hand edit since CHA last wrote it is never overwritten without asking.
 */
async function decideNow(root: string | null, dockerfile: string, change: DecideChange): Promise<boolean> {
  if (!root) { vscode.window.showErrorMessage('CHA: open a folder first.'); return false; }
  const full = path.join(root, dockerfile), name = path.basename(full);
  const refuse = () => { vscode.window.showWarningMessage(`CHA: ${name} has unsaved changes. Nothing was written; save your edits and try again.`); return false; };
  if (unsaved(full)) return refuse();
  try {
    const current = fs.readFileSync(full, 'utf8');
    let r = await decideAndRebuild(root, dockerfile, current, change);
    if ('mismatch' in r) {
      if (await vscode.window.showWarningMessage(MISMATCH, { modal: true }, 'Use my version') !== 'Use my version') return false;
      save(root, await adoptCurrent(root, load(root, dockerfile)!, current));
      r = await decideAndRebuild(root, dockerfile, current, change);
      if ('mismatch' in r) return false;   // cannot happen: the record now matches `current`
    }
    // Deep's or the registry's wait: never write over edits made meanwhile.
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(full));
    if (doc.isDirty) return refuse();
    if (doc.getText() !== current) { vscode.window.showWarningMessage(`CHA: ${name} changed while CHA worked. Nothing was written; try again.`); return false; }
    const edit = new vscode.WorkspaceEdit(), e = minimalEdit(current, r.text);
    if (e.start !== e.end || e.text) edit.replace(doc.uri, new vscode.Range(doc.positionAt(e.start), doc.positionAt(e.end)), e.text);
    const dir = path.dirname(full);
    for (const [f, text] of Object.entries(r.extraWrites)) edit.createFile(vscode.Uri.file(path.join(dir, f)), { ignoreIfExists: true, contents: Buffer.from(text) });
    for (const f of r.extraDeletes) edit.deleteFile(vscode.Uri.file(path.join(dir, f)), { ignoreIfNotExists: true });
    // VS Code answers false for an empty edit: a decision that changes no text (advice, or a second click) is still saved.
    if (edit.size && !await vscode.workspace.applyEdit(edit)) { vscode.window.showWarningMessage(`CHA: could not write ${name}. Nothing was changed.`); return false; }
    if (doc.isDirty) await doc.save();
    save(root, r.record);
    dockerfilesView.refresh();
    return true;
  } catch (e) { vscode.window.showErrorMessage(`CHA: ${message(e)}`); return false; }
}

const deciding = new Map<string, Promise<unknown>>();
/** One decision at a time per Dockerfile (a second click waits for the first), with progress: the first one looks image digests up, which takes seconds. */
function decide(root: string | null, dockerfile: string, change: DecideChange): Promise<boolean> {
  const key = path.join(root ?? '', dockerfile);
  const go = async () => vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `CHA: updating ${dockerfile}` }, () => decideNow(root, dockerfile, change));
  const next = (deciding.get(key) ?? Promise.resolve()).then(go, go);
  deciding.set(key, next);
  return next;
}

/** Accept / Reject a whole proposal: Quick's every change, or Deep's recommendation. */
async function decideProposal(uri: string, decision: Decision) {
  const p = proposals.get(uri);
  if (!p) { vscode.window.showWarningMessage('CHA: this proposal is no longer open. Run CHA again.'); return; }
  // Never decide on a proposal made for an older version of the file (Deep harden takes minutes).
  let now: string | null = null;
  try { now = fs.readFileSync(path.join(p.root, p.dockerfile), 'utf8'); } catch { /* deleted meanwhile */ }
  if (now !== p.analysedText) { vscode.window.showWarningMessage(`CHA: ${path.basename(p.dockerfile)} changed since CHA read it. Nothing was written; save your edits and run CHA again.`); return; }
  if (await decide(p.root, p.dockerfile, p.kind === 'quick' ? { keys: p.keys, decision } : { deep: decision, shown: true, run: p.run }))
    vscode.window.showInformationMessage(`CHA: saved your decision for ${p.dockerfile}.`);
}

/** Show the proposal next to the Dockerfile; Accept / Reject here or in the diff's title bar records the decision. */
async function offerProposal(root: string, dockerfile: string, analysedText: string, kind: 'quick' | 'deep', keys: string[], label: string, proposed: string, question: string, checkIt?: () => Promise<void>, runtime?: string,
  /** Deep: the run whose diff this is; Accept decides exactly that run. */ run?: string) {
  const dockerfilePath = path.join(root, dockerfile);
  // A fresh URI each time: VS Code caches virtual documents, so reusing one would show an older proposal.
  const proposedUri = vscode.Uri.from({ scheme: PROPOSED_SCHEME, path: dockerfilePath + '.proposed', query: String(++proposalCount) });
  proposals.set(proposedUri.toString(), { text: proposed, root, dockerfile, kind, keys, analysedText, run });
  await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(dockerfilePath), proposedUri, label);
  let pick = await vscode.window.showInformationMessage(question, 'Accept', ...(checkIt ? ['Check it'] : []), ...(runtime ? [COPY_RUNTIME] : []), 'Reject');
  while (pick === COPY_RUNTIME) { pick = await copyRuntime(runtime!, question, ['Accept', ...(checkIt ? ['Check it'] : []), 'Reject']); }
  if (pick === 'Check it') { await checkIt!(); return; }
  if (pick === 'Accept' || pick === 'Reject') await decideProposal(proposedUri.toString(), pick === 'Accept' ? 'accepted' : 'rejected');
}

type DecisionArg = DecisionNode | DockerfileNode | vscode.Uri | undefined;
const dockerfileOf = (arg: DecisionArg) => arg && 'kind' in arg ? (arg.kind === 'decision' ? arg.dockerfile : arg.o.dockerfile) : undefined;

/** One row's Accept / Reject: Deep, a part of Deep, or one Quick change. */
async function decideRow(n: DecisionNode | undefined, decision: Decision) {
  if (!n?.r.key) return;
  // A Deep run CHA cannot confirm it made (an older CHA, or a report.json someone added): never written without its diff.
  if (n.r.key === 'deep' && n.r.unproven && decision === 'accepted') {
    const root = workspaceRoot();
    if (!root) return;
    try {
      const current = fs.readFileSync(path.join(root, n.dockerfile), 'utf8');
      const dry = await decideAndRebuild(root, n.dockerfile, current, { deep: 'accepted', shown: true, run: n.r.run });   // nothing saved or written here
      // A hand-edited file: decide() asks first; without `shown` it then refuses the unconfirmed run, so nothing is written unseen.
      if ('mismatch' in dry) { await decide(root, n.dockerfile, { deep: 'accepted', run: n.r.run }); return; }
      await offerProposal(root, n.dockerfile, current, 'deep', [], `${n.dockerfile} ↔ Deep recommendation CHA cannot confirm it made`, dry.text,
        `CHA cannot confirm it made this Deep run (an older CHA, or a report someone added to the project). Check the diff. Apply it to ${n.dockerfile}?`, undefined, undefined, n.r.run);
    } catch (e) { vscode.window.showErrorMessage(`CHA: ${message(e)}`); }
    return;
  }
  await decide(workspaceRoot(), n.dockerfile, n.r.key === 'deep' ? { deep: decision, run: n.r.run } : n.r.deepPart ? { deepPart: n.r.key, decision } : { key: n.r.key, decision });
}

/** Accept all / Reject all: from a proposal diff's title bar (that proposal), or from the sidebar (every undecided Quick row). */
async function decideAll(arg: DecisionArg, decision: Decision) {
  const uri = arg instanceof vscode.Uri ? arg : dockerfileOf(arg) ? undefined : vscode.window.activeTextEditor?.document.uri;
  if (uri?.scheme === PROPOSED_SCHEME) { await decideProposal(uri.toString(), decision); return; }
  const dockerfile = dockerfileOf(arg), root = workspaceRoot();
  if (!dockerfile || !await decide(root, dockerfile, { all: decision })) return;
  vscode.window.showInformationMessage(decidedAllMessage(await status(root!, dockerfile, fs.readFileSync(path.join(root!, dockerfile), 'utf8')), dockerfile, decision));
}

/** The sidebar's wrench: Accept all on every Dockerfile with open recommendations. Files with unsaved edits are skipped. */
async function fixAll() {
  const root = workspaceRoot();
  if (!root) { vscode.window.showErrorMessage('CHA: open a folder first.'); return; }
  const open: string[] = [], skipped: string[] = [], unreadable: string[] = [];
  let total = 0;
  for (const rel of findDockerfiles(root)) {
    try {
      const n = openRows((await status(root, rel, fs.readFileSync(path.join(root, rel), 'utf8'))).items).length;
      if (!n) continue;
      if (unsaved(path.join(root, rel))) { skipped.push(rel); continue; }
      open.push(rel); total += n;
    } catch { unreadable.push(rel); }
  }
  const left = [skipped.length ? `Skipped (unsaved edits): ${skipped.join(', ')}.` : '', unreadable.length ? `Could not read: ${unreadable.join(', ')}.` : ''].filter(Boolean).join(' ');
  if (!open.length) { vscode.window.showInformationMessage(`CHA: no open Quick recommendations${left ? ` to accept. ${left}` : ': every one is already decided.'}`); return; }
  const ok = await vscode.window.showWarningMessage(`Accept ${total} recommendation${total === 1 ? '' : 's'} in ${open.length} Dockerfile${open.length === 1 ? '' : 's'}?`,
    { modal: true, detail: `${open.join('\n')}\n\nCHA writes the changes into these files. They are rule-based, not built or tested. You can reject any of them later.${left ? `\n\n${left}` : ''}` }, 'Accept all');
  if (ok !== 'Accept all') return;
  const failed: string[] = [];
  for (const rel of open) if (!await decide(root, rel, { all: 'accepted' })) failed.push(rel);
  vscode.window.showInformationMessage([`CHA: accepted the recommendations in ${open.length - failed.length} of ${open.length} Dockerfiles.`,
    failed.length ? `Not changed: ${failed.join(', ')}.` : '', left].filter(Boolean).join(' '));
}

/** Check it: Deep harden on exactly the file as it is now (one candidate, tested next to the original). */
async function checkItCommand(context: vscode.ExtensionContext, arg: DecisionArg) {
  const root = workspaceRoot(), dockerfile = dockerfileOf(arg);
  if (!root || !dockerfile) return;
  const full = path.join(root, dockerfile);
  if (unsaved(full)) { vscode.window.showWarningMessage(`CHA: ${path.basename(full)} has unsaved changes. Save it first, then Check it.`); return; }
  let text: string;
  try { text = fs.readFileSync(full, 'utf8'); } catch (e) { vscode.window.showErrorMessage(`CHA: ${message(e)}`); return; }
  await deepHarden(context, { o: { dockerfile } }, { name: 'check-it', proposed: text, changes: [], extraFiles: {} });
}

/** A sidebar row, or a squiggle's code action: `root` is the Dockerfile's own workspace folder (multi-root); the sidebar's is the first. */
type HardenItem = { o: { dockerfile: string }; root?: string };

async function quickHarden(context: vscode.ExtensionContext, item?: HardenItem) {
  const root = item?.root ?? workspaceRoot();
  if (!root) { vscode.window.showErrorMessage('CHA: open a folder first.'); return; }
  const dockerfile = item?.o.dockerfile ?? await pickDockerfile(root);
  if (!dockerfile) return;
  try {
    const p = readProject({ root, dockerfile });
    const r = await fast(fastInput(p), { preferDistroless: false, quick: true });
    output.clear();
    output.appendLine(formatFast(r));
    output.show(true);
    // The diff shows exactly what its Accept writes: the applied changes, minus the ones rejected earlier (suggestions stay for the sidebar).
    const rec = load(root, dockerfile), keys = proposalKeys(r.changes, rec?.changes);
    if (!keys.length) {
      const n = r.changes.length;
      const msg = n ? `CHA: ${dockerfile}: no automatic changes; ${n} ${n === 1 ? 'thing needs' : 'things need'} your decision (see the CHA output).` : `CHA: ${dockerfile} already follows CHA's rules.`;
      if (await vscode.window.showInformationMessage(msg, COPY_RUNTIME) === COPY_RUNTIME) { await vscode.env.clipboard.writeText(runtimeSnippet(r.proposed, quickRuntimeOpts(r))); vscode.window.showInformationMessage('CHA: runtime settings copied.'); }
      return;
    }
    let shown = r.proposed;
    if (rec) {
      // A dry run: nothing is saved or written until Accept. A hand-edited file (mismatch) shows Quick on the file as it is.
      const dry = await decideAndRebuild(root, dockerfile, p.dockerfileText, { keys, decision: 'accepted' });
      if (!('mismatch' in dry)) shown = dry.text;
    }
    await offerProposal(root, dockerfile, p.dockerfileText, 'quick', keys, `${dockerfile} ↔ CHA Quick harden (not built or tested)`, shown,
      `Quick harden suggests ${keys.length} changes (rule-based, not built or tested). Apply them to ${dockerfile}, or Check it (build and test it next to the original)?`,
      () => deepHarden(context, { o: { dockerfile }, root },{ name: 'quick-harden', proposed: shown, changes: r.changes, extraFiles: r.extraFiles }),
      runtimeSnippet(shown, quickRuntimeOpts(r)));
  } catch (e) { vscode.window.showErrorMessage(`CHA: ${message(e)}`); }
}

async function deepHarden(context: vscode.ExtensionContext, item?: HardenItem, only?: CandidateSpec) {
  const root = item?.root ?? workspaceRoot();
  if (!root) { vscode.window.showErrorMessage('CHA: open a folder first.'); return; }
  const dockerfile = item?.o.dockerfile ?? await pickDockerfile(root);
  if (!dockerfile || alreadyRunning(dockerfile)) return;
  const healthPath = await vscode.window.showInputBox({ prompt: 'Health check path, if your service has one (e.g. /healthz). Leave empty if not.', value: cfg().get<string>('deep.healthPath', ''), validateInput: healthPathProblem });
  if (healthPath === undefined) return;
  const envExample = path.join(root, path.dirname(dockerfile), '.env.example');
  try {
    const dhi = cfg().get<boolean>('deep.dhi', false) && await dhiUsable();
    if (cfg().get<boolean>('deep.dhi', false) && !dhi) vscode.window.showInformationMessage('CHA: continuing Deep harden without Docker Hardened Images (not logged in to dhi.io).');
    const ai = only ? undefined : await aiBackend(context);
    let profile: { id: string; title: string } | undefined;
    try { profile = readProject({ root, dockerfile }).profile ?? undefined; } catch { /* thorough() reports an unreadable Dockerfile */ }
    const r = await exclusive(dockerfile, 'Deep harden', () => withRun(deepTitle(profile?.title, ai?.name, estimate(profile?.id)),
      (progress, signal) => thorough({
        progress, signal, root, dockerfile, only, healthPath: healthPath || undefined, envFile: fs.existsSync(envExample) ? envExample : undefined, ai,
        aiLog: line => output.appendLine(line), log: line => output.appendLine(line), cleanupKeep: cleanupKeep(),
        settings: { preferDistroless: cfg().get<boolean>('deep.distroless', true), tryAll: cfg().get<boolean>('deep.tryAll', false), dhi },
      })));
    if (!r) return;
    const report = vscode.Uri.file(path.join(r.workDir, 'report.md'));
    await vscode.commands.executeCommand('markdown.showPreview', report);
    if (!r.winner) { vscode.window.showInformationMessage(`CHA: ${r.message}`); return; }
    // Rule A or the owner's root setting may have changed Quick's text; the header comment always differs.
    const code = (t: string) => t.split('\n').filter(l => !l.startsWith('#')).join('\n');
    const adapted = !!only && code(r.winner.proposed) !== code(only.proposed);
    await offerProposal(root, dockerfile, r.understand.dockerfileText ?? '', 'deep', [], `${dockerfile} ↔ CHA verified recommendation`, r.winner.proposed,
      r.behaviorVerified
        ? `CHA built and checked the "${r.winner.name}" candidate${adapted ? ' (adapted from Quick harden after testing)' : ''} (see the report). Apply it to ${dockerfile}?`
        : `Behavior NOT verified (the original did not start here). Apply the "${r.winner.name}" candidate to ${dockerfile} anyway?`,
      undefined, undefined, path.basename(r.workDir));
  } catch (e) { vscode.window.showErrorMessage(`CHA: ${message(e)}`); }
}

/** CHA: Clean up. Lists CHA's older images and run folders with sizes; removes them only after Remove. */
async function cleanupCommand() {
  const root = workspaceRoot();
  if (!root) { vscode.window.showErrorMessage('CHA: open a folder first.'); return; }
  try {
    const plan = planCleanup({ ...await gatherCleanup(root, run, line => output.appendLine(line)), keep: cleanupKeep() });
    if (!plan.images.length && !plan.runs.length) { vscode.window.showInformationMessage('CHA: nothing to clean up.'); return; }
    const detail = [...plan.images.map(i => `${i.ref} (${mb(i.bytes)} MB)`), ...plan.runs.map(r => `${path.relative(root, r.dir)} (${mb(r.bytes)} MB)`)].join('\n');
    const ask = `Remove ${plan.images.length} CHA images and ${plan.runs.length} run folders (up to ${mb(plan.totalBytes)} MB: shared layers are counted once per image)? CHA keeps accepted images, the latest run's image, images in cha.cleanup.keep and every image it did not make.`;
    if (await vscode.window.showWarningMessage(ask, { modal: true, detail }, 'Remove') !== 'Remove') return;
    await removeCleanup(root, plan, run, line => output.appendLine(line));
    vscode.window.showInformationMessage('CHA: clean up done. The Output panel lists what was removed.');
  } catch (e) { vscode.window.showErrorMessage(`CHA: ${message(e)}`); }
}

const NAMES = { copilot: 'GitHub Copilot', claude: 'Claude Code' };

async function pickAssistant(who: Assistant | undefined, verb: string): Promise<Assistant | undefined> {
  if (who === 'copilot' || who === 'claude') return who;
  const picked = await vscode.window.showQuickPick(Object.values(NAMES), { placeHolder: `${verb} CHA for which AI assistant?` });
  return picked === undefined ? undefined : picked === NAMES.copilot ? 'copilot' : 'claude';
}

const cleanupKeep = () => cfg().get<string[]>('cleanup.keep', []);

/** cha.cleanup.keep changed: the registered MCP servers get the new list (only their CHA_CLEANUP_KEEP changes). */
function passKeepToAssistants() {
  const root = workspaceRoot();
  if (!root) return;
  for (const who of ['copilot', 'claude'] as const) {
    try {
      if (updateKeep(root, who, cleanupKeep()) === 'has-comments')
        output.appendLine(`CHA: ${who === 'copilot' ? '.vscode/mcp.json' : '.mcp.json'} has comments, so CHA left it as it is. To pass the new cha.cleanup.keep to ${NAMES[who]}, connect CHA again.`);
    } catch (e) { output.appendLine(`CHA: could not pass cha.cleanup.keep to ${NAMES[who]}: ${message(e)}`); }
  }
}

async function connectAssistantCommand(context: vscode.ExtensionContext, arg?: Assistant) {
  const root = workspaceRoot();
  if (!root) { vscode.window.showErrorMessage('CHA: open a folder first.'); return; }
  const who = await pickAssistant(arg, 'Connect');
  if (!who) return;
  try { connect(root, who, serverScript(context.extensionPath, context.extensionMode === vscode.ExtensionMode.Development), cleanupKeep()); } catch (e) { vscode.window.showErrorMessage(message(e)); return; }
  updateStatusBar(root);
  assistantsView.refresh();
  vscode.window.showInformationMessage(who === 'claude'
    ? 'CHA: connected for Claude Code (.mcp.json). It asks you to approve project servers the first time; restart its session to pick CHA up.'
    : 'CHA: connected for GitHub Copilot (.vscode/mcp.json).');
}

async function disconnectAssistantCommand(arg?: Assistant) {
  const root = workspaceRoot();
  if (!root) { vscode.window.showErrorMessage('CHA: open a folder first.'); return; }
  const who = await pickAssistant(arg, 'Disconnect');
  if (!who) return;
  if (await vscode.window.showWarningMessage(`Disconnect CHA from ${NAMES[who]}?`, { modal: true }, 'Disconnect') !== 'Disconnect') return;
  try { disconnect(root, who); } catch (e) { vscode.window.showErrorMessage(message(e)); return; }
  updateStatusBar(root);
  assistantsView.refresh();
}

export function activate(context: vscode.ExtensionContext) {
  output = vscode.window.createOutputChannel('CHA');
  setLog(line => output.appendLine(line));
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBarItem.show();
  updateStatusBar(workspaceRoot());
  dockerfilesView = new DockerfilesView(workspaceRoot, running);
  assistantsView = new AssistantsView(workspaceRoot);
  settingsView = new SettingsView(() => anyApiKey(context));
  void migrateAiSettings(context).catch(e => output.appendLine(`CHA: could not move the old AI settings: ${message(e)}`));
  // Keep the sidebar current: Dockerfile edits, new scans, and MCP registrations made elsewhere.
  const refresh = () => { dockerfilesView.refresh(); assistantsView.refresh(); updateStatusBar(workspaceRoot()); };
  // One refresh per burst (a Deep run or an Accept writes several files); CHA's own run files and source files never count.
  const soon = debounce(refresh, 300), onFile = (uri: vscode.Uri) => { if (sidebarCares(uri.fsPath)) soon(); };
  for (const glob of [DOCKERFILE_GLOB, '**/.cha/runs/*/understand.json', '**/.cha/decisions/*.json', '**/.mcp.json', '**/.vscode/mcp.json']) {
    const w = vscode.workspace.createFileSystemWatcher(glob);
    w.onDidCreate(onFile); w.onDidChange(onFile); w.onDidDelete(onFile);
    context.subscriptions.push(w);
  }

  context.subscriptions.push(
    output,
    statusBarItem,
    vscode.workspace.registerTextDocumentContentProvider(PROPOSED_SCHEME, { provideTextDocumentContent: uri => proposals.get(uri.toString())?.text ?? '' }),
    vscode.window.registerTreeDataProvider('cha.dockerfiles', dockerfilesView),
    vscode.window.registerTreeDataProvider('cha.assistants', assistantsView),
    vscode.window.registerTreeDataProvider('cha.settings', settingsView),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('cha')) settingsView.refresh();
      if (e.affectsConfiguration('cha.cleanup.keep')) passKeepToAssistants();
    }),
    vscode.commands.registerCommand('cha.refresh', refresh),
    vscode.commands.registerCommand('cha.quickHarden', (item?: DockerfileNode) => quickHarden(context, item)),
    vscode.commands.registerCommand('cha.deepHarden', (item?: DockerfileNode) => deepHarden(context, item)),
    vscode.commands.registerCommand('cha.accept', (n?: DecisionNode) => decideRow(n, 'accepted')),
    vscode.commands.registerCommand('cha.reject', (n?: DecisionNode) => decideRow(n, 'rejected')),
    vscode.commands.registerCommand('cha.fixAll', fixAll),
    vscode.commands.registerCommand('cha.acceptAll', (arg?: DecisionArg) => decideAll(arg, 'accepted')),
    vscode.commands.registerCommand('cha.rejectAll', (arg?: DecisionArg) => decideAll(arg, 'rejected')),
    vscode.commands.registerCommand('cha.checkIt', (arg?: DecisionArg) => checkItCommand(context, arg)),
    vscode.commands.registerCommand('cha.cleanup', cleanupCommand),
    vscode.commands.registerCommand('cha.editSetting', editSettingCommand),
    vscode.commands.registerCommand('cha.openSettings', () => vscode.commands.executeCommand('workbench.action.openSettings', '@ext:' + context.extension.id)),
    vscode.commands.registerCommand('cha.setApiKey', () => setApiKeyCommand(context)),
    vscode.commands.registerCommand('cha.chooseAgent', () => chooseAgentCommand(context)),
    vscode.commands.registerCommand('cha.chooseModel', () => chooseModelCommand(context)),
    vscode.commands.registerCommand('cha.connectAssistant', (who: Assistant) => connectAssistantCommand(context, who)),
    vscode.commands.registerCommand('cha.disconnectAssistant', (who: Assistant) => disconnectAssistantCommand(who)),
  );
  registerDiagnostics(context, decide);
}

export function deactivate() {}
