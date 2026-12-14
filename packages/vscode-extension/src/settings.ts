import { DEFAULT_ANTHROPIC_MODEL, DEFAULT_GOOGLE_MODEL, DEFAULT_NVIDIA_MODEL } from '@cha/core';

/** The CHA settings shown in the sidebar: what each is set to, and how a click changes it. Pure: no vscode import. */
export interface SettingRow {
  key: string;            // setting name under "cha.", or "" for an action row
  label: string;
  value: string;
  kind: 'bool' | 'choice' | 'text' | 'command' | 'info';
  choices?: string[];
  command?: string;       // for kind "command"
  tooltip: string;
}

const onOff = (b: unknown) => (b ? 'on' : 'off');

export const PROVIDERS = ['anthropic', 'google', 'nvidia'] as const;
export const PROVIDER_NAMES: Record<string, string> = { anthropic: 'Anthropic', google: 'Google', nvidia: 'NVIDIA' };
/** Models offered per API provider; the first is the default. */
export const PROVIDER_MODELS: Record<string, string[]> = {
  anthropic: [DEFAULT_ANTHROPIC_MODEL, 'claude-sonnet-5-5'],
  google: [DEFAULT_GOOGLE_MODEL, 'gemini-2.5-flash'],
  nvidia: [DEFAULT_NVIDIA_MODEL, 'meta/llama-3.3-70b-instruct'],
};
/** Claude Code's model aliases; the first is the default. */
export const CLAUDE_MODELS = ['sonnet', 'opus', 'haiku'];

/**
 * The saved model if it can belong to this agent, else the agent's default ('' = Copilot's first): switching the agent in VS Code's
 * Settings editor leaves the old agent's model behind.
 */
export function modelFor(agent: string, model: string, provider: string): string {
  if (agent === 'claude-code') return CLAUDE_MODELS.includes(model) || model.startsWith('claude-') ? model : CLAUDE_MODELS[0];
  if (agent === 'copilot-vscode') return CLAUDE_MODELS.includes(model) ? '' : model;
  const other = CLAUDE_MODELS.includes(model) || Object.entries(PROVIDER_MODELS).some(([p, ms]) => p !== provider && ms.includes(model));
  return model && !other ? model : PROVIDER_MODELS[provider]?.[0] ?? '';
}

/** "Sonnet via Claude Code", "GPT-5 via GitHub Copilot", "gemini-2.5-pro via Google API key". */
export function agentLabel(agent: string, model: string, provider: string): string {
  const m = modelFor(agent, model, provider);
  if (agent === 'claude-code') return `${m.charAt(0).toUpperCase()}${m.slice(1)} via Claude Code`;
  if (agent === 'copilot-vscode') return `${m || 'First model'} via GitHub Copilot`;
  if (agent === 'api-key') return `${m || '?'} via ${PROVIDER_NAMES[provider] ?? provider} API key`;
  return 'off';
}

/** cha.ai.agent for a setup from before agents existed: a provider with a saved key, or the editor's models. */
export function migratedAgent(provider: string | undefined, keySaved: boolean): string | undefined {
  if (provider === 'vscode') return 'copilot-vscode';
  if ((PROVIDERS as readonly string[]).includes(provider ?? '') && keySaved) return 'api-key';
  return undefined;
}

/** True when AI help was on before agents existed and the migration finds no agent for it: the user must be told it is now off. */
/** `allowExternal`: its inspect() values. A workspace value counts here (it once turned AI on), though the setting now ignores it. */
export const lostAi = (provider: string | undefined, keySaved: boolean, allowExternal: { globalValue?: boolean; workspaceValue?: boolean } | undefined) =>
  !!(allowExternal?.workspaceValue ?? allowExternal?.globalValue) && provider !== 'off' && !migratedAgent(provider, keySaved);

/** inWorkspace(key): the value comes from this workspace's settings, so a change applies here only. */
export function settingRows(get: (key: string) => unknown, apiKeySet: boolean, inWorkspace: (key: string) => boolean = () => false): SettingRow[] {
  const aiOn = !!get('ai.allowExternal');
  const agent = String(get('ai.agent') ?? 'off');
  const [model, via] = agentLabel(agent, String(get('ai.model') ?? ''), String(get('ai.provider') ?? '')).split(' via ');
  const rows: SettingRow[] = [
    { key: 'quick.inlineDiagnostics', label: 'Quick: findings in the editor', value: onOff(get('quick.inlineDiagnostics') ?? true), kind: 'bool',
      tooltip: 'Show Quick harden findings as squiggles in open Dockerfiles (offline), with one-click line fixes.' },
    { key: 'deep.distroless', label: 'Deep: distroless', value: onOff(get('deep.distroless') ?? true), kind: 'bool',
      tooltip: 'Deep harden tries distroless runtimes when they fit the workload; otherwise slim. Never for ML/GPU images. Quick harden never uses distroless.' },
    { key: 'deep.dhi', label: 'Deep: Docker Hardened Images', value: onOff(get('deep.dhi')), kind: 'bool',
      tooltip: 'Deep harden also tries dhi.io images (needs docker login dhi.io with a free Docker account).' },
    { key: 'deep.tryAll', label: 'Deep: try every candidate', value: onOff(get('deep.tryAll')), kind: 'bool',
      tooltip: 'Build and check every candidate and keep the best, instead of stopping at the first that works. Slower.' },
    { key: 'deep.healthPath', label: 'Deep: health check path', value: String(get('deep.healthPath') || 'none'), kind: 'text',
      tooltip: 'Path Deep harden calls on the original and on each candidate, e.g. /healthz. Asked for each run, pre-filled with this.' },
    { key: 'ai.allowExternal', label: 'Deep: AI help', value: onOff(get('ai.allowExternal') ?? false), kind: 'bool',
      tooltip: 'When on, CHA sends your Dockerfile, manifest files, Python import lines, build errors and container log lines to the AI provider, and logs every AI step. Your source files are not sent as files. Build errors and container log lines can show parts of them, or of any file the app prints. Off: fully rule-based, nothing leaves your machine.' },
    { key: '', label: 'Deep: AI agent', value: via ? `${via}${aiOn ? '' : ' (AI help is off)'}` : 'off',
      kind: 'command', command: 'cha.chooseAgent',
      tooltip: 'Which AI Deep harden asks: Claude Code, Copilot in VS Code, or your own API key. CHA never reads or stores the agents\' logins.' },
    ...(via ? [{ key: '', label: 'Deep: AI model', value: model, kind: 'command' as const, command: 'cha.chooseModel', tooltip: `Which ${via} model Deep harden asks. Click to pick another.` }] : []),
    { key: '', label: 'AI API key', value: apiKeySet ? 'set' : 'not set', kind: 'command', command: 'cha.setApiKey',
      tooltip: 'Your own key for Anthropic, Google or NVIDIA, kept in VS Code secret storage.' },
    { key: '', label: 'Approved registries', value: 'coming in a later update', kind: 'info',
      tooltip: "Using your organisation's approved registry images (which images to suggest, which rules apply) is planned as a separate feature. Today CHA suggests official images, distroless and Docker Hardened Images only." },
    { key: '', label: 'All CHA settings…', value: '', kind: 'command', command: 'cha.openSettings', tooltip: 'Open the Settings editor filtered to CHA.' },
  ];
  for (const r of rows) if (r.key && inWorkspace(r.key)) { r.value += ' (this workspace)'; r.tooltip += ' Set in this workspace: a change applies here only.'; }
  return rows;
}

/** Why a health check path would be refused by Deep harden, or null when it is fine (empty = no health check). */
export const healthPathProblem = (v: string): string | null =>
  v === '' || /^\/[\w\-./~%?=&]*$/.test(v) ? null : 'Must start with / (for example /healthz), or be empty for none.';

/** The value a click on a bool row stores. */
export const toggled = (row: SettingRow) => !row.value.startsWith('on');
