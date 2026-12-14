import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CORE_VERSION, readProject, fastInput } from './index';

test('core exposes its version', () => {
  assert.equal(CORE_VERSION, '0.3.0');
});

test('fastInput: fast() input from a project, with the Dockerfile\'s folder and name', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-input-'));
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'sub', 'Dockerfile.prod'), 'FROM node:22\nCMD ["node","a.js"]\n');
  const p = readProject({ root, dockerfile: 'sub/Dockerfile.prod' });
  assert.deepEqual(fastInput(p), { root: path.join(root, 'sub'), dockerfileName: 'Dockerfile.prod', dockerfileText: p.dockerfileText, dockerfile: p.dockerfile, profile: p.profile, user: p.user });
});
