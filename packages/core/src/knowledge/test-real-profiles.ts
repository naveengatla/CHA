import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { loadProfiles, matchProfile } from './profiles';

const profiles = loadProfiles();
const byId = (id: string) => profiles.find(p => p.id === id)!;

test('the bundled pack has the five first profiles and they all validate', () => {
  assert.deepEqual(profiles.map(p => p.id).sort(), ['dotnet-web', 'dotnet-worker', 'go-static', 'java-service', 'ml-gpu', 'node-web', 'python-web', 'rust', 'static-site']);
});

test('ML/GPU is patch-and-harden-only and never lists CUDA libraries as removable', () => {
  const ml = byId('ml-gpu');
  assert.equal(ml.stance, 'patch-and-harden-only');
  assert.ok(ml.alwaysKeep.some(k => k.startsWith('cuDNN')));
  assert.ok(!ml.knownRemovable.some(r => /cudnn|nccl|cublas|libcudart/i.test(r.name)));
  assert.equal(ml.runtimeBases.distroless, undefined);
});

test('version rules: Python and Go bump within a minor, Node and Java within a major', () => {
  assert.equal(byId('python-web').versionRule, 'minor');
  assert.equal(byId('go-static').versionRule, 'minor');
  assert.equal(byId('node-web').versionRule, 'major');
  assert.equal(byId('java-service').versionRule, 'major');
});

test('distroless versions are listed where distroless only ships some runtime versions', () => {
  assert.deepEqual(byId('python-web').distrolessVersions, ['3.13']);
  assert.ok(!byId('node-web').distrolessVersions!.includes('20'), 'Node 20 is end of life');
});

test('real detection: a pytorch requirements file on python:3.12 is treated as ML/GPU, a flask app as python-web', () => {
  assert.equal(matchProfile({ files: ['requirements.txt'], baseImages: ['python:3.12'], text: 'torch==2.5\nnumpy' }, profiles)?.id, 'ml-gpu');
  assert.equal(matchProfile({ files: ['requirements.txt'], baseImages: ['python:3.12'], text: 'flask==3.0' }, profiles)?.id, 'python-web');
  assert.equal(matchProfile({ files: ['package.json'], baseImages: ['node:22'], text: '"express"' }, profiles)?.id, 'node-web');
  assert.equal(matchProfile({ files: ['go.mod'], baseImages: ['golang:1.23', 'gcr.io/distroless/static-debian13'], text: '' }, profiles)?.id, 'go-static');
});

test('new stacks do not steal detection: nginx final stage of a Node build stays node-web, a .NET web project stays dotnet-web', () => {
  const m = (files: string[], baseImages: string[], text = '') => matchProfile({ files, baseImages, text }, profiles)?.id;
  assert.equal(m(['Cargo.toml'], ['rust:1.82']), 'rust');
  assert.equal(m(['package.json', 'package-lock.json'], ['node:22', 'nginx:1.27-alpine']), 'node-web');
  assert.equal(m([], ['nginx:1.27']), 'static-site');
  const sdk = 'mcr.microsoft.com/dotnet/sdk:8.0', aspnet = 'mcr.microsoft.com/dotnet/aspnet:8.0', runtime = 'mcr.microsoft.com/dotnet/runtime:8.0';
  assert.equal(m(['*.csproj'], [sdk, aspnet], '<project sdk="microsoft.net.sdk.web">'), 'dotnet-web');
  assert.equal(m(['*.csproj'], [sdk], '<project sdk="microsoft.net.sdk.web">'), 'dotnet-web');
  assert.equal(m([], [sdk, aspnet]), 'dotnet-web');
  assert.equal(m(['*.csproj'], [sdk], '<project sdk="microsoft.net.sdk.worker">'), 'dotnet-worker');
  assert.equal(m(['*.csproj'], [sdk], '<project sdk="microsoft.net.sdk">'), 'dotnet-worker');
  assert.equal(m([], [sdk, runtime]), 'dotnet-worker');
  // A plain SDK project that references ASP.NET Core is a web app: it needs the aspnet runtime.
  assert.equal(m(['*.csproj'], [sdk], '<project sdk="microsoft.net.sdk"><itemgroup><frameworkreference include="microsoft.aspnetcore.app" /></itemgroup></project>'), 'dotnet-web');
});

test('removablePackages: seeded for slim Debian runtimes, none for ML; DHI entries for Java, .NET and ML', () => {
  const names = (id: string) => byId(id).removablePackages?.map(r => r.name);
  assert.deepEqual(names('node-web'), ['curl', 'wget', 'git', 'gnupg', 'dirmngr']);
  assert.deepEqual(names('python-web'), ['curl', 'wget', 'git', 'gcc', 'g++', 'make', 'libc6-dev']);
  assert.deepEqual(names('java-service'), ['curl', 'wget', 'git']);
  assert.equal(byId('ml-gpu').removablePackages, undefined);
  assert.equal(byId('java-service').runtimeBases.dhi, 'dhi.io/eclipse-temurin:{major}');
  assert.equal(byId('dotnet-web').runtimeBases.dhi, 'dhi.io/aspnetcore:{major}');
  assert.deepEqual(byId('ml-gpu').runtimeBases.dhiMl, { pytorch: 'dhi.io/pytorch:{framework}-cuda{cuda}-cudnn9-debian13', cuda: 'dhi.io/nvidia-cuda:{cuda}-cudnn' });
});

test('no profile or rules file has double-encoded UTF-8', () => {
  const dir = path.join(__dirname, '..', '..', 'knowledge');
  for (const f of [path.join(dir, 'rules.json'), ...fs.readdirSync(path.join(dir, 'profiles')).map(n => path.join(dir, 'profiles', n))]) {
    const t = fs.readFileSync(f, 'utf8');
    assert.ok(!t.includes('\u00e2\u20ac') && !t.includes('\u00e2\u2020'), `${f} has mojibake`);
  }
});
