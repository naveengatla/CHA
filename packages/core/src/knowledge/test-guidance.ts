import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRules, guidance } from './guidance';
import { loadProfiles } from './profiles';
import { NODE_LTS_TARGET } from '../fast/versions';

const profiles = loadProfiles();
const rules = loadRules();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cha-guide-'));

test('the shipped rules G1..G28 load first, then the Quick-widening ids, each with a source', () => {
  assert.equal(rules.length, 46);
  assert.deepEqual(rules.slice(0, 28).map(r => r.id), Array.from({ length: 28 }, (_, i) => `G${i + 1}`));
  for (const r of rules) assert.match(r.source, /^https:\/\//);
});

test('guidance for a stack name gives the profile bases, keep/remove lists and its rules', () => {
  const g = guidance({ stack: 'python', profiles, rules });
  assert.match(g, /Python/);
  assert.match(g, /distroless\/python3/);
  assert.match(g, /Never remove/);
  assert.match(g, /G1 /);
  assert.match(g, /cha_quick_harden/);              // tells the agent how to check its draft
});

test('guidance for a new project folder recognises the workload from its manifests (no Dockerfile yet)', () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'go.mod'), 'module x\n');
  assert.match(guidance({ root, profiles, rules }), /Go/);
});

test('ML guidance says patch and harden only: no distroless swap', () => {
  const g = guidance({ stack: 'pytorch', profiles, rules });
  assert.match(g, /patch and harden only/i);
  assert.doesNotMatch(g, /Runtime \(distroless\)/);
});

test('unknown workload still gets every build-time rule', () => {
  const g = guidance({ stack: 'cobol', profiles, rules });
  assert.match(g, /No workload profile matched/);
  for (const id of ['G1', 'G8', 'G12', 'G16']) assert.match(g, new RegExp(`${id} `));
});

test('code imports count: a trainer folder that imports torch gets ML guidance, never distroless', () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'requirements.txt'), 'scikit-learn==1.5.2\n');
  fs.writeFileSync(path.join(root, 'train.py'), 'import os\nimport torch\nfrom torch import nn\n');
  const g = guidance({ root, profiles, rules });
  assert.match(g, /ML/);
  assert.doesNotMatch(g, /Runtime \(distroless/);
});

test('.NET has a profile: chiseled runtime, port 8080, the built-in app user', () => {
  const g = guidance({ stack: 'dotnet', profiles, rules });
  assert.match(g, /\.NET/);
  assert.match(g, /noble-chiseled/);
  assert.match(g, /\$APP_UID/);
  assert.match(g, /8080/);
  const root = tmp();
  fs.writeFileSync(path.join(root, 'Api.csproj'), '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>');
  assert.match(guidance({ root, profiles, rules }), /aspnet:8\.0-noble-chiseled/);
});

test('versions are filled in from the project, or a stated default when there is none', () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'package.json'), '{"engines":{"node":"22.x"}}');
  assert.match(guidance({ root, profiles, rules }), /nodejs22-debian13/);
  const g = guidance({ stack: 'node', profiles, rules });
  assert.match(g, /nodejs24-debian13/);
  assert.match(g, /no version found/i);
  const java = tmp();
  fs.writeFileSync(path.join(java, 'pom.xml'), '<project><properties><maven.compiler.release>21</maven.compiler.release></properties></project>');
  assert.match(guidance({ root: java, profiles, rules }), /java21-debian13/);
});

test('Go treats go.mod as a minimum; Java names a Maven build image', () => {
  assert.match(guidance({ stack: 'go', profiles, rules }), /minimum/);
  assert.match(guidance({ stack: 'java', profiles, rules }), /maven:3\.9-eclipse-temurin/);
});

test('ML guidance covers CPU apps on python images (slim, same Python)', () => {
  assert.match(guidance({ stack: 'pytorch', profiles, rules }), /python:\S*-slim/);
});

test('a dependency\'s "engines" in package-lock.json never sets the Node version', () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"app","dependencies":{"express":"4"}}');
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{"packages":{"node_modules/depd":{"engines":{"node":">= 0.6"}}}}');
  const g = guidance({ root, profiles, rules });
  assert.doesNotMatch(g, /node:0/);
  assert.match(g, /No version found in the project: CHA suggests 24/);
  fs.writeFileSync(path.join(root, '.nvmrc'), 'v22.11.0\n');
  assert.match(guidance({ root, profiles, rules }), /nodejs22-debian13/);
});

test('a minimum such as engines ">=20" gets CHA\'s current default (24), not the oldest allowed major', () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'package.json'), '{"engines":{"node":">=20"},"dependencies":{"express":"4"}}');
  const g = guidance({ root, profiles, rules });
  assert.match(g, /node:24-trixie-slim/);
  assert.match(g, /at least 20, so the bases use 24/);
  assert.match(g, /distroless\/nodejs24/);
});

test('an end-of-life version is followed by the bases and called out with what to do', () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'app.csproj'), '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>');
  const g = guidance({ root, profiles, rules });
  assert.match(g, /aspnet:8\.0/);
  assert.match(g, /8 reached end of life on 2026-11-10\. Plan the move to 10/);
  assert.doesNotMatch(g, /move to \.NET 10, the current LTS/, 'no second, conflicting instruction');
  const go = guidance({ stack: 'go', profiles, rules });
  assert.doesNotMatch(go, /golang:1\.\d+-debian13/);
  assert.match(go, /dhi\.io\/static/);
});

test('Java guidance lists the DHI Temurin line; ML lists the DHI PyTorch/CUDA lines; Go has no dhi.io/golang', () => {
  assert.match(guidance({ stack: 'java', profiles, rules }), /dhi\.io\/eclipse-temurin:21/);
  assert.match(guidance({ stack: 'dotnet', profiles, rules }), /dhi\.io\/aspnetcore:/);
  const ml = guidance({ stack: 'pytorch', profiles, rules });
  assert.match(ml, /dhi\.io\/pytorch:\{framework\}-cuda\{cuda\}-cudnn9-debian13/);
  assert.match(ml, /dhi\.io\/nvidia-cuda:\{cuda\}-cudnn/);
  const go = guidance({ stack: 'go', profiles, rules });
  assert.doesNotMatch(go, /dhi\.io\/golang/);
  assert.match(go, /dhi\.io\/static/);
});

test('DHI notes: nonroot UID 65532 and ports above 1024 for .NET and Java', () => {
  for (const stack of ['dotnet', 'java']) {
    const g = guidance({ stack, profiles, rules });
    assert.match(g, /65532/);
    assert.match(g, /above 1024/);
  }
});

test('G25 names CIS Docker Benchmark 4.8', () => {
  assert.match(rules.find(r => r.id === 'G25')!.rule, /CIS Docker Benchmark 4\.8/);
});

test('node target matches quick', () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'Dockerfile'), 'FROM node:20\n');
  assert.match(guidance({ root, profiles, rules }), new RegExp(`Plan the move to ${NODE_LTS_TARGET}:`));
});
