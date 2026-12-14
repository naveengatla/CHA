import test from 'node:test';
import assert from 'node:assert/strict';
import { progressText, percentDone, pickModel, editorModel, deepTitle } from './progress';

test('deepTitle names the workload, the AI and the estimate, leaving out what is unknown', () => {
  assert.equal(deepTitle('Python web app', 'Sonnet via Claude Code', 'about 2 to 9 minutes'), 'CHA Deep harden · Python web app · AI: Sonnet via Claude Code · about 2 to 9 minutes');
  assert.equal(deepTitle(undefined, undefined, 'about 2 to 12 minutes'), 'CHA Deep harden · about 2 to 12 minutes');
});

test('the popup shows time so far, the step of how many, and what CHA is doing', () => {
  assert.equal(progressText(160_000, 'Candidate 1 of 2 (slim-runtime): running next to the original', { step: 5, total: 7 }),
    '2:40 · step 5 of 7 · Candidate 1 of 2 (slim-runtime): running next to the original');
  assert.equal(progressText(4_000, 'Building your image', { step: 1 }), '0:04 · Building your image');
});

test('the percentage follows step/total and never goes back when the total grows', () => {
  assert.equal(percentDone({ step: 3, total: 10 }, 0), 30);
  assert.equal(percentDone({ step: 4, total: 20 }, 30), 30);
  assert.equal(percentDone(undefined, 12), 12);
});

test('the AI model setting picks that model from the editor\'s list; empty picks the first', () => {
  const models = [{ id: 'gpt-4o-mini', family: 'gpt-4o-mini', name: 'GPT-4o mini' }, { id: 'claude-sonnet-4.5', family: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5' }];
  assert.equal(pickModel(models)?.id, 'gpt-4o-mini');
  assert.equal(pickModel(models, 'claude-sonnet')?.id, 'claude-sonnet-4.5');
  assert.equal(pickModel(models, 'Claude Sonnet 4.5')?.id, 'claude-sonnet-4.5');
  assert.equal(pickModel(models, 'gemini'), undefined);
  assert.equal(editorModel(models, 'gemini')?.id, 'gpt-4o-mini', 'a model no longer offered falls back to the first');
  assert.equal(editorModel(models, 'claude-sonnet')?.id, 'claude-sonnet-4.5');
  assert.equal(editorModel([], 'x'), undefined);
});
