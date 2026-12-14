import test from 'node:test';
import assert from 'node:assert/strict';
import { settingRows, toggled, healthPathProblem, agentLabel, modelFor, migratedAgent, lostAi } from './settings';

test('settings rows show the current values, with defaults when nothing is set', () => {
  const rows = settingRows(() => undefined, false);
  const v = Object.fromEntries(rows.map(r => [r.label, r.value]));
  assert.equal(v['Deep: distroless'], 'on');
  assert.equal(v['Deep: Docker Hardened Images'], 'off');
  assert.equal(v['Deep: health check path'], 'none');
  assert.equal(v['Deep: AI agent'], 'off');
  assert.equal(v['Deep: AI model'], undefined, 'no model row without an agent');
  assert.equal(v['AI API key'], 'not set');
  assert.equal(v['Quick: findings in the editor'], 'on');
});

test('settings rows reflect stored values, and a bool click flips it', () => {
  const store: Record<string, unknown> = { 'deep.distroless': false, 'deep.healthPath': '/healthz' };
  const rows = settingRows(k => store[k], true);
  const d = rows.find(r => r.key === 'deep.distroless')!;
  assert.equal(d.value, 'off');
  assert.equal(toggled(d), true);
  assert.equal(rows.find(r => r.key === 'deep.healthPath')!.value, '/healthz');
  assert.equal(rows.find(r => r.label === 'AI API key')!.value, 'set');
  assert.equal(rows.find(r => r.label === 'Approved registries')!.value, 'coming in a later update');
  assert.ok(rows.every(r => r.tooltip.length > 0));
});

test('AI help is off by default, and the agent row says so', () => {
  const v = Object.fromEntries(settingRows(() => undefined, false).map(r => [r.label, r.value]));
  assert.equal(v['Deep: AI help'], 'off');
  assert.equal(v['Deep: AI agent'], 'off');
});

test('the AI agent and AI model rows each show and change their own part', () => {
  const row = (store: Record<string, unknown>) => {
    const [a, m] = ['Deep: AI agent', 'Deep: AI model'].map(l => settingRows(k => store[k], true).find(r => r.label === l)!);
    return { value: `${m.value} via ${a.value}`, commands: [a.command, m.command] };
  };
  const r = row({ 'ai.allowExternal': true, 'ai.agent': 'claude-code', 'ai.model': 'sonnet' });
  assert.equal(r.value, 'Sonnet via Claude Code');
  assert.deepEqual(r.commands, ['cha.chooseAgent', 'cha.chooseModel']);
  assert.equal(row({ 'ai.allowExternal': true, 'ai.agent': 'claude-code' }).value, 'Sonnet via Claude Code');
  assert.equal(row({ 'ai.agent': 'claude-code', 'ai.model': 'haiku' }).value, 'Haiku via Claude Code (AI help is off)');
  assert.equal(row({ 'ai.allowExternal': true, 'ai.agent': 'copilot-vscode', 'ai.model': 'GPT-5' }).value, 'GPT-5 via GitHub Copilot');
  assert.equal(row({ 'ai.allowExternal': true, 'ai.agent': 'api-key', 'ai.provider': 'google', 'ai.model': 'gemini-2.5-pro' }).value, 'gemini-2.5-pro via Google API key');
  assert.equal(agentLabel('api-key', '', 'anthropic'), 'claude-opus-5-5 via Anthropic API key');
});

test('a model left from another agent is not used: the agent gets its own default', () => {
  assert.equal(modelFor('claude-code', 'GPT-5', ''), 'sonnet');
  assert.equal(modelFor('claude-code', 'claude-opus-5-5', ''), 'claude-opus-5-5');
  assert.equal(modelFor('copilot-vscode', 'sonnet', ''), '');
  assert.equal(modelFor('copilot-vscode', 'Claude Sonnet 5', ''), 'Claude Sonnet 5');
  assert.equal(modelFor('api-key', 'haiku', 'anthropic'), 'claude-opus-5-5');
  assert.equal(modelFor('api-key', 'gemini-2.5-flash', 'anthropic'), 'claude-opus-5-5');
  assert.equal(modelFor('api-key', 'my-own-model', 'nvidia'), 'my-own-model');
});

test('migration: a provider with a saved key becomes api-key; vscode becomes copilot-vscode; the rest stays off', () => {
  assert.equal(migratedAgent('anthropic', true), 'api-key');
  assert.equal(migratedAgent('anthropic', false), undefined);
  assert.equal(migratedAgent('vscode', false), 'copilot-vscode');
  assert.equal(migratedAgent('auto', true), undefined);
  assert.equal(migratedAgent(undefined, true), undefined);
});

test('migration: AI that was on and now has no agent is announced; AI that was off or explicitly off is not', () => {
  const on = { globalValue: true };
  assert.equal(lostAi(undefined, false, on), true, 'the old default auto');
  assert.equal(lostAi('auto', true, on), true);
  assert.equal(lostAi('google', false, on), true, 'a provider without its key');
  assert.equal(lostAi('anthropic', true, on), false, 'migrated to api-key');
  assert.equal(lostAi('vscode', false, on), false, 'migrated to copilot-vscode');
  assert.equal(lostAi('off', false, on), false);
  assert.equal(lostAi(undefined, false, {}), false, 'AI help was off');
  assert.equal(lostAi(undefined, false, undefined), false, 'AI help was off');
});

test('migration: AI turned on only in a workspace (now ignored there) is announced too', () => {
  assert.equal(lostAi(undefined, false, { workspaceValue: true }), true);
  assert.equal(lostAi(undefined, false, { globalValue: true, workspaceValue: false }), false, 'the workspace had it off');
});

test('a value set in this workspace is marked, so a click is known to apply here only', () => {
  const rows = settingRows(k => (k === 'deep.distroless' ? false : undefined), false, k => k === 'deep.distroless');
  assert.equal(rows.find(r => r.key === 'deep.distroless')!.value, 'off (this workspace)');
  assert.equal(rows.find(r => r.key === 'deep.tryAll')!.value, 'off');
  assert.equal(toggled({ ...rows[0], value: 'on (this workspace)' }), false);
});

test('health path: must start with / or be empty', () => {
  assert.equal(healthPathProblem('/healthz'), null);
  assert.equal(healthPathProblem(''), null);
  assert.match(healthPathProblem('healthz')!, /start with \//);
});
