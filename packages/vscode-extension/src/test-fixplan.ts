import test from 'node:test';
import assert from 'node:assert/strict';
import type { Change } from '@cha/core';
import * as path from 'path';
import { diagnosticsFor, editorChanges, clickedFix, minimalEdit, proposalKeys, decideLineFixes, ownRoot } from './fixplan';

const ch = (rule: string, applied: boolean, fix?: Change['fix'], title = rule): Change => ({ rule, title, reason: 'why', tested: false, applied, ...(fix ? { fix } : {}) });
const apt = ch('apt-get', true, { line: 3, endLine: 4, text: 'RUN apt-get install -y x' });
const pin = ch('pin-base', true, { line: 0, endLine: 0, text: 'FROM node:22@{digest}', lookup: 'node:22' }, 'Pin node:22 by digest');
const env = ch('python-env', true, { line: 1, endLine: 0, text: 'ENV X=1' });
const user = ch('non-root', true);
const port = ch('port-1024', false);
const add = ch('add-checksum', false, undefined, 'Verify the download in line 7');

test('diagnosticsFor: line fixes at their lines (warning), structural at the final FROM (info), suggestions at the FROM or the line they name (hint)', () => {
  const d = diagnosticsFor([apt, env, user, port, add], 5);
  assert.deepEqual(d.map(x => [x.kind, x.severity, x.line, x.endLine]), [
    ['line', 'warning', 3, 4],
    ['line', 'warning', 0, 0],      // an insertion after line 0 is shown on line 0
    ['structural', 'info', 5, 5],
    ['suggestion', 'hint', 5, 5],
    ['suggestion', 'hint', 6, 6],
  ]);
  assert.ok(d.every(x => x.message.startsWith('CHA: ')));
  assert.equal(d[2].change, user);
});

test('editorChanges: pins from lineFixes replace the offline "Pin … by digest" suggestion; other line fixes are not doubled', () => {
  const offlinePin = ch('pin-base', false, undefined, 'Pin node:22 by digest');
  const out = editorChanges([apt, pin], [apt, user, offlinePin, port]);
  assert.deepEqual(out, [apt, pin, user, port]);
});

const k = (c: Change, key: string): Change => ({ ...c, key });

test('squiggles skip rejected line fixes, and any other rejected change or suggestion; accepted and undecided stay', () => {
  const a = k(apt, 'apt-get@runtime'), p = k(pin, 'pin-base@runtime:node'), u = k(user, 'non-root@runtime'), s = k(port, 'port-1024'), e = k(env, 'python-env');
  const out = editorChanges([a, p, e], [a, u, s], { 'apt-get@runtime': 'rejected', 'pin-base@runtime:node': 'accepted', 'non-root@runtime': 'rejected', 'port-1024': 'rejected' });
  assert.deepEqual(out, [p, e]);
  assert.deepEqual(diagnosticsFor(out, 5).map(d => d.kind), ['line', 'line']);   // nothing left for "Apply Quick harden…"
});

test('decideLineFixes: with a record, a pin is looked up and stored first; a failed lookup writes and decides nothing for it', async () => {
  const p = k(pin, 'pin-base:node'), a = k(apt, 'apt-get');
  const run = async (stored: Record<string, string>, digest: string | null, fixes: Change[]) => {
    const asked: string[] = [], storedPins: Record<string, string>[] = [], decided: string[][] = [];
    const r = await decideLineFixes(fixes, stored, async ref => { asked.push(ref); return digest; }, x => storedPins.push(x), async keys => { decided.push(keys); return true; });
    return { r, asked, storedPins, decided };
  };
  // The record lacks the digest, the lookup succeeds: stored, then the pin is decided with the rest.
  let t = await run({}, 'sha256:abc', [a, p]);
  assert.deepEqual(t.storedPins, [{ 'node:22': 'sha256:abc' }]);
  assert.deepEqual(t.decided, [['apt-get', 'pin-base:node']]);
  assert.deepEqual(t.r, { written: [a, p], failed: [] });
  // The lookup fails: nothing stored, the pin is not decided, the other fix still is, and the summary can name the image.
  t = await run({}, null, [a, p]);
  assert.deepEqual([t.storedPins, t.decided, t.r], [[], [['apt-get']], { written: [a], failed: ['node:22'] }]);
  // Only the pin, and it fails: no decision at all.
  t = await run({}, null, [p]);
  assert.deepEqual([t.decided, t.r], [[], { written: [], failed: ['node:22'] }]);
  // The record already has the digest: no lookup.
  t = await run({ 'node:22': 'sha256:old' }, null, [p]);
  assert.deepEqual([t.asked, t.decided], [[], [['pin-base:node']]]);
  // decide() refused (unsaved, changed, Cancel): null, nothing counted.
  assert.equal(await decideLineFixes([a], {}, async () => null, () => {}, async () => false), null);
});

test('proposalKeys: the applied changes a Quick diff shows, each once, never an earlier-rejected one or a suggestion', () => {
  const changes = [k(apt, 'apt-get'), k(apt, 'apt-get'), k(user, 'non-root'), k(env, 'python-env'), k(port, 'port-1024'), ch('no-key', true)];
  assert.deepEqual(proposalKeys(changes, { 'python-env': 'rejected', 'non-root': 'accepted' }), ['apt-get', 'non-root']);
  assert.deepEqual(proposalKeys(changes), ['apt-get', 'non-root', 'python-env']);
});

test('clickedFix: a pin fix clicked while offline writes nothing and says why', async () => {
  const r = await clickedFix(pin, async () => null);
  assert.deepEqual(r, { error: 'CHA: could not look up node:22; nothing changed' });
});

test('clickedFix: a pin fix gets its digest; a plain fix is returned as is', async () => {
  assert.deepEqual(await clickedFix(pin, async () => 'sha256:abc'), { fix: { line: 0, endLine: 0, text: 'FROM node:22@sha256:abc' } });
  let asked = false;
  assert.deepEqual(await clickedFix(apt, async () => { asked = true; return null; }), { fix: apt.fix });
  assert.equal(asked, false);
});

test('minimalEdit: replaces only the part that differs, so the rest of the buffer and the cursor stay put', () => {
  const before = 'FROM a\r\nRUN apt install x\r\nCMD y\r\n', after = 'FROM a\r\nRUN apt-get install -y x\r\nCMD y\r\n';
  const e = minimalEdit(before, after);
  assert.equal(before.slice(0, e.start) + e.text + before.slice(e.end), after);
  assert.ok(e.start >= 'FROM a\r\nRUN apt'.length && e.end <= before.indexOf('\r\nCMD'));
  const same = minimalEdit('abc', 'abc');
  assert.equal(same.start, same.end);
  const del = minimalEdit('aXa', 'aa');
  assert.equal('aXa'.slice(0, del.start) + del.text + 'aXa'.slice(del.end), 'aa');
});

test('a Dockerfile belongs to its own workspace folder, not the first one', () => {
  const one = path.resolve('/ws/one'), two = path.resolve('/ws/two'), inner = path.resolve('/ws/two/svc');
  assert.deepEqual(ownRoot(path.join(two, 'Dockerfile'), [one, two]), { root: two, rel: 'Dockerfile' });
  assert.deepEqual(ownRoot(path.join(one, 'api', 'Dockerfile'), [one, two]), { root: one, rel: 'api/Dockerfile' });
  // Nested folders: the innermost one, as VS Code's getWorkspaceFolder.
  assert.deepEqual(ownRoot(path.join(inner, 'Dockerfile'), [two, inner]), { root: inner, rel: 'Dockerfile' });
  // A file in no workspace folder: its own folder.
  assert.deepEqual(ownRoot(path.resolve('/elsewhere/Dockerfile'), [one, two]), { root: path.resolve('/elsewhere'), rel: 'Dockerfile' });
  assert.deepEqual(ownRoot(path.resolve('/ws/one-more/Dockerfile'), [one]), { root: path.resolve('/ws/one-more'), rel: 'Dockerfile' }, 'a name prefix is not a parent folder');
});
