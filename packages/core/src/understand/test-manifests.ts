import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readManifests } from './manifests';

test('readManifests lists known manifest files and returns their text lowercased', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-man-'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"dependencies":{"Express":"4"}}');
  fs.writeFileSync(path.join(dir, 'requirements.txt'), 'Torch==2.4');
  fs.writeFileSync(path.join(dir, 'README.md'), 'not a manifest');
  const m = readManifests(dir);
  assert.deepEqual(m.files, ['package.json', 'requirements.txt']);
  assert.ok(m.text.includes('express') && m.text.includes('torch==2.4'));
  assert.ok(!m.text.includes('not a manifest'));
});

test('readManifests caps very large manifests', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-man-'));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), 'x'.repeat(1_000_000));
  assert.ok(readManifests(dir).text.length <= 200_000 + 100);
});

test('readManifests on a folder with no manifests returns empty signals', () => {
  assert.deepEqual(readManifests(fs.mkdtempSync(path.join(os.tmpdir(), 'cha-man-'))), { files: [], text: '' });
});

test('.NET projects are recognised from *.csproj; Python imports are read for the workload', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-mf-'));
  fs.writeFileSync(path.join(dir, 'Api.csproj'), '<Project Sdk="Microsoft.NET.Sdk.Web"/>');
  fs.writeFileSync(path.join(dir, 'train.py'), 'import torch\n');
  const m = readManifests(dir);
  assert.ok(m.files.includes('*.csproj'));
  assert.match(m.text, /microsoft\.net\.sdk\.web/);
  assert.match(m.text, /import torch/);
});
