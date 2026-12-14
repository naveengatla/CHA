import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import type { Item, Status } from '@cha/core';
import { row, details, decisionRows, NOT_VERIFIED, sidebarCares, debounce, openRows, decidedAllMessage } from './rows';

const o = { dockerfile: 'web/Dockerfile', workload: 'Node.js web app', base: 'node:22', user: 'root', fixes: ['Run as node', 'Split into build and runtime stages'] };
const st = (items: Item[], more: Partial<Status> = {}): Status => {
  const undecided = items.filter(i => !i.decision && !i.partOfFile).length;
  return { items, undecided, green: undecided === 0, notVerified: false, olderDeep: false, ...more };
};
const item = (title: string, decision?: Item['decision'], more: Partial<Item> = {}): Item => ({ key: title.toLowerCase(), title, reason: 'why', applied: true, ...(decision ? { decision } : {}), ...more });
const scan = { dockerfile: 'web/Dockerfile', when: '2026-12-01T06:02:10Z', sizeBytes: 1_552_000_000, critical: 57, high: 427, user: 'root' };

test('a never-scanned Dockerfile shows workload and fix count, and says it is not scanned', () => {
  const r = row(o);
  assert.equal(r.label, 'web/Dockerfile');
  assert.equal(r.description, 'Node.js web app · 2 fixes · not scanned');
  assert.equal(r.level, 'warn');            // no decisions read yet
});

test('row level: ok when everything is decided, warn while something is undecided, whatever the score or user', () => {
  assert.equal(row({ ...o, score: 40 }, undefined, st([item('Run as node', 'accepted'), item('Split', 'rejected')])).level, 'ok');
  assert.equal(row({ ...o, user: 'node', score: 100 }, undefined, st([item('Run as node', 'accepted'), item('Split')])).level, 'warn');
  assert.equal(row({ ...o, score: 100 }, undefined, st([])).level, 'ok');
  assert.match(row(o, undefined, st([item('A'), item('B'), item('C', 'accepted')])).description, /^Node\.js web app · 2 to decide · not scanned$/);
  assert.match(row(o, undefined, st([item('C', 'accepted')])).description, /all decided/);
});

test('row level: error only for a Dockerfile CHA cannot read; criticals with no fix keep the icon and show in the tooltip', () => {
  const bad = row({ dockerfile: 'x/Dockerfile', user: 'root', fixes: [], error: 'x/Dockerfile has no FROM line.' });
  assert.deepEqual([bad.level, bad.description], ['error', 'x/Dockerfile has no FROM line.']);
  const scanned = row({ ...o, lastScan: scan }, undefined, st([item('Run as node', 'accepted')]));
  assert.equal(scanned.level, 'ok');
  assert.equal(scanned.description, 'Node.js web app · all decided · 1552 MB, 57 critical, 427 high');
  assert.match(scanned.tooltip, /57 critical with no fix available/);
  assert.equal(row({ ...o, lastScan: scan }, undefined, st([item('Run as node')])).level, 'warn');
  assert.doesNotMatch(row({ ...o, lastScan: scan }, undefined, st([item('Run as node')])).tooltip, /no fix available/);   // a recommendation may still fix them
});

test('details list the facts', () => {
  assert.deepEqual(details(o), ['Workload: Node.js web app', 'Base image: node:22', 'Runs as: root', 'Last Deep harden: none yet (run Deep harden)']);
});

test('a Dockerfile CHA is working on shows what is running instead of its usual summary', () => {
  assert.deepEqual(row(o, 'Deep harden'), { label: 'web/Dockerfile', description: 'Deep harden running…', tooltip: 'Deep harden running…', level: 'busy' });
});

test('an accepted or outdated Deep harden run is labelled', () => {
  const s2 = { ...scan, sizeBytes: 212_000_000, critical: 0, high: 3, user: '65532' };
  assert.match(row({ ...o, user: '65532', fixes: [], lastScan: { ...s2, state: 'accepted' } }).description, /recommendation applied/);
  const old = row({ ...o, user: 'node', fixes: [], score: 100, lastScan: { ...s2, critical: 19, state: 'changed' } }, undefined, st([]));
  assert.equal(old.level, 'ok');
  assert.match(old.description, /changed since/);
  assert.doesNotMatch(old.tooltip, /no fix available/);   // a run on an older version says nothing about this one
});

test('decision row labels: accepted, rejected, undecided and part of your file', () => {
  const rows = decisionRows(st([item('Split', 'accepted'), item('Leave curl out', 'rejected'), item('Add a .dockerignore'),
    item('Run as user 10001', 'accepted', { partOfFile: true, applied: false })]));
  const text = rows.map(r => `${r.label} ${r.description}`.trim());
  assert.deepEqual(text.slice(0, 4), ['✔ Split [Reject]', '✘ Leave curl out [Accept]', '○ Add a .dockerignore [Accept] [Reject]', '✔ Run as user 10001 (now part of your file)']);
  assert.deepEqual(rows.slice(0, 4).map(r => r.actions), [['reject'], ['accept'], ['accept', 'reject'], []]);
  assert.deepEqual(rows.slice(4).map(r => [r.label, r.command]), [['Accept all remaining', 'cha.acceptAll'], ['Reject all remaining', 'cha.rejectAll']]);
  assert.equal(rows[0].key, 'split');
  assert.equal(decisionRows(st([item('Move Node from 20 to 24', 'accepted', { applied: false })]))[0].label, '✔ Advice: Move Node from 20 to 24', 'accepting advice changes no text');
  assert.equal(decisionRows(st([item('Pin node:22 by digest', undefined, { applied: false })]))[0].label, '○ Pin node:22 by digest', 'accepting a pin does change the text');
});

test('decision rows: a Deep accepted with a part rejected is not verified and offers Check it; nothing left means no "all remaining" rows', () => {
  const rows = decisionRows(st([item("Use Deep's verified recommendation (slim-runtime)", 'accepted', { key: 'deep' }), item('Run as user', 'rejected', { key: 'non-root@runtime', deepPart: true })], { notVerified: true }));
  assert.deepEqual(rows.map(r => r.label), ["✔ Use Deep's verified recommendation (slim-runtime)", NOT_VERIFIED, '✘ Run as user']);
  assert.equal(NOT_VERIFIED, 'Changed after testing: not verified. Run Check it to test this version.');
  assert.equal(rows[1].command, 'cha.checkIt');
  assert.equal(rows[2].deepPart, true);
});

test('decision rows: a Deep run CHA cannot confirm keeps that flag, so its Accept shows the diff first', () => {
  const rows = decisionRows(st([item("Use Deep's recommendation (slim-runtime): not confirmed as CHA's own run", undefined, { key: 'deep', unproven: true } as Partial<Item>)]));
  assert.equal((rows[0] as { unproven?: boolean }).unproven, true);
});

test('decision rows: a Deep row carries its run id, so Accept decides exactly the run it shows', () => {
  const rows = decisionRows(st([item("Use Deep's recommendation (slim-runtime)", undefined, { key: 'deep', run: 'run-1' } as Partial<Item>)]));
  assert.equal(rows[0].run, 'run-1');
});

test('row: the score comes from status() when there is one (the sidebar skips overview\'s Quick run)', () => {
  assert.match(row({ ...o, fixes: [] }, undefined, st([], { score: 77 })).description, /score 77/);
  assert.match(row({ ...o, score: 40 }).description, /score 40/);
});

test('sidebarCares: Dockerfiles, run summaries, decisions and MCP files; never CHA\'s own run files or source files', () => {
  for (const f of ['C:\\w\\web\\Dockerfile', '/w/api/prod.Dockerfile', '/w/Containerfile', '/w/.cha/runs/r1/understand.json', 'C:\\w\\.cha\\decisions\\web%2FDockerfile.json', '/w/.mcp.json', '/w/.vscode/mcp.json'])
    assert.ok(sidebarCares(f), f);
  for (const f of ['C:\\w\\.cha\\runs\\r1\\Dockerfile.original', '/w/.cha/runs/r1/Dockerfile.slim-runtime', '/w/.cha/runs/r1/Dockerfile.proposed', '/w/.cha/runs/r1/Dockerfile.original.dockerignore',
    '/w/src/understand/test-dockerfile.ts', '/w/docs/dockerfile.md', '/w/.cha/runs/r1/report.json', '/w/package.json'])
    assert.ok(!sidebarCares(f), f);
});

test('debounce: a burst of calls runs the function once, after the quiet time', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let n = 0;
    const d = debounce(() => n++, 300);
    d(); d(); mock.timers.tick(200); d();
    mock.timers.tick(299);
    assert.equal(n, 0);
    mock.timers.tick(1);
    assert.equal(n, 1);
  } finally { mock.timers.reset(); }
});

test('Accept all says what CHA could not do and that Deep is still open', () => {
  const s = st([item('Split', 'accepted'), item('Remove API_TOKEN', 'accepted', { applied: false }), item('Use Deep', undefined, { key: 'deep' })]);
  assert.deepEqual(openRows(s.items), []);
  assert.equal(decidedAllMessage(s, 'web/Dockerfile', 'accepted'),
    "CHA: accepted every open recommendation for web/Dockerfile. CHA cannot make this one for you: Remove API_TOKEN. Deep's recommendation is still open: decide it on its own row.");
  assert.equal(decidedAllMessage(st([item('Split', 'rejected')]), 'Dockerfile', 'rejected'), 'CHA: rejected every open recommendation for Dockerfile.');
});
