import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateProfile, loadProfiles, matchProfile, Profile } from './profiles';

const base = {
  id: 'node', title: 'Node.js web', stance: 'standard', versionRule: 'major',
  detect: { files: ['package.json'], baseImages: ['node'] },
  runtimeBases: { distroless: 'gcr.io/distroless/nodejs22-debian12', slim: 'node:22-slim' },
  alwaysKeep: ['ca-certificates'], knownRemovable: [{ name: 'git', reason: 'build-only' }], hardening: ['non-root'],
};

const gpu = {
  ...base, id: 'ml-gpu', title: 'ML / GPU', stance: 'patch-and-harden-only', versionRule: 'minor',
  detect: { markers: ['torch', 'nvidia/cuda'] }, knownRemovable: [],
};

test('validateProfile accepts a well-formed profile', () => {
  assert.equal(validateProfile(base, 'node.json').id, 'node');
});

test('validateProfile rejects a bad stance, naming the file and field', () => {
  assert.throws(() => validateProfile({ ...base, stance: 'yolo' }, 'node.json'), /node\.json.*stance/);
});

test('validateProfile rejects a knownRemovable entry without a reason', () => {
  assert.throws(() => validateProfile({ ...base, knownRemovable: [{ name: 'git' }] }, 'node.json'), /knownRemovable/);
});

test('loadProfiles reads every .json in a folder and rejects duplicate ids', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-profiles-'));
  fs.writeFileSync(path.join(dir, 'node.json'), JSON.stringify(base));
  fs.writeFileSync(path.join(dir, 'gpu.json'), JSON.stringify(gpu));
  fs.writeFileSync(path.join(dir, 'README.md'), 'ignored');
  assert.deepEqual(loadProfiles(dir).map(p => p.id).sort(), ['ml-gpu', 'node']);
  fs.writeFileSync(path.join(dir, 'dup.json'), JSON.stringify(base));
  assert.throws(() => loadProfiles(dir), /duplicate.*node/);
});

const profiles = [validateProfile(base, 'a'), validateProfile(gpu, 'b')] as Profile[];

test('matchProfile picks the profile whose files and base image match', () => {
  const p = matchProfile({ files: ['package.json'], baseImages: ['node:22'], text: 'express' }, profiles);
  assert.equal(p?.id, 'node');
});

test('matchProfile: a GPU marker wins over a language match (safest stance first)', () => {
  const p = matchProfile({ files: ['package.json'], baseImages: ['nvidia/cuda:12.4-runtime'], text: '' }, profiles);
  assert.equal(p?.id, 'ml-gpu');
});

test('matchProfile returns null when nothing matches (unknown → refreshed + hardening only)', () => {
  assert.equal(matchProfile({ files: ['Gemfile'], baseImages: ['ruby:3.3'], text: '' }, profiles), null);
});

test('matchProfile matches base images by repository name, not substring', () => {
  assert.equal(matchProfile({ files: [], baseImages: ['mynodejunk:1'], text: '' }, profiles), null);
  assert.equal(matchProfile({ files: [], baseImages: ['docker.io/library/node:22-slim'], text: '' }, profiles)?.id, 'node');
});

test('validateProfile checks removablePackages and dhiMl', () => {
  const ok = { ...base, removablePackages: [{ name: 'curl', reason: 'x', when: 'no-healthcheck-uses' }] };
  assert.equal(validateProfile(ok, 'n.json').removablePackages?.length, 1);
  assert.throws(() => validateProfile({ ...base, removablePackages: [{ name: 'curl' }] }, 'n.json'), /removablePackages/);
  assert.throws(() => validateProfile({ ...base, removablePackages: [{ name: 'curl', reason: 'x', when: 'sometimes' }] }, 'n.json'), /removablePackages/);
  assert.throws(() => validateProfile({ ...base, runtimeBases: { dhiMl: { pytorch: 'a' } } }, 'n.json'), /dhiMl/);
});
