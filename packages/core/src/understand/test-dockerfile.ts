import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseDockerfile, findDockerfiles, hideSecrets, restoreSecrets } from './dockerfile';

test('parses a single-stage Dockerfile with comments and line continuations', () => {
  const d = parseDockerfile([
    '# syntax=docker/dockerfile:1',
    'FROM python:3.12',
    'RUN apt-get update && \\',
    '    apt-get install -y curl',
    '',
    'CMD ["python", "app.py"]',
  ].join('\n'));
  assert.equal(d.stages.length, 1);
  assert.equal(d.stages[0].base, 'python:3.12');
  assert.deepEqual(d.stages[0].instructions.map(i => i.keyword), ['FROM', 'RUN', 'CMD']);
  const runI = d.stages[0].instructions[1];
  assert.equal(runI.args, 'apt-get update &&     apt-get install -y curl');
  assert.deepEqual([runI.line, runI.endLine], [2, 3]);
});

test('parses multi-stage names, --platform, and marks stage-based FROM', () => {
  const d = parseDockerfile('FROM --platform=$BUILDPLATFORM golang:1.23 AS build\nRUN go build\nFROM build AS test\nFROM gcr.io/distroless/static-debian12\nCOPY --from=build /app /app');
  assert.deepEqual(d.stages.map(s => [s.name, s.base, s.fromStage]), [
    ['build', 'golang:1.23', false], ['test', 'build', true], [undefined, 'gcr.io/distroless/static-debian12', false],
  ]);
  assert.equal(d.stages[0].platform, '$BUILDPLATFORM');
});

test('resolves FROM ${ARG} from global ARG defaults, and leaves unresolvable ones visible', () => {
  const d = parseDockerfile('ARG NODE_VERSION=22\nARG REGISTRY\nFROM node:${NODE_VERSION}-slim\nFROM ${REGISTRY}/app:${TAG:-1.0}');
  assert.equal(d.stages[0].base, 'node:${NODE_VERSION}-slim');
  assert.equal(d.stages[0].baseResolved, 'node:22-slim');
  assert.equal(d.stages[1].baseResolved, '${REGISTRY}/app:1.0');
  assert.equal(d.stages[1].unresolved, true);
  assert.equal(d.stages[0].unresolved, false);
});

test('keywords are case-insensitive and FROM is required', () => {
  assert.equal(parseDockerfile('from alpine:3.20\nrun echo hi').stages[0].instructions[1].keyword, 'RUN');
  assert.equal(parseDockerfile('# nothing here\n').stages.length, 0);
});

test('findDockerfiles finds common names and skips node_modules / .git / dist', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-find-'));
  for (const f of ['Dockerfile', 'api/Dockerfile.prod', 'web/web.Dockerfile', 'Containerfile', 'node_modules/x/Dockerfile', '.git/Dockerfile', 'dist/Dockerfile', 'notes.md',
    'src/dockerfile.ts', 'src/test-dockerfile.js', 'docs/Dockerfile.md', 'Dockerfile.yml']) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), 'FROM alpine');
  }
  assert.deepEqual(findDockerfiles(root), ['Containerfile', 'Dockerfile', 'api/Dockerfile.prod', 'web/web.Dockerfile']);
});

test('dockerignore files are not Dockerfiles', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-find-'));
  for (const f of ['Dockerfile', 'Dockerfile.cha.dockerignore', 'Dockerfile.dockerignore', 'web.Dockerfile.dockerignore']) fs.writeFileSync(path.join(root, f), 'x');
  assert.deepEqual(findDockerfiles(root), ['Dockerfile']);
});

test('hideSecrets hides secret values and leaves names, variables and look-alikes; restoreSecrets brings back only whole own lines', () => {
  const own = 'FROM x\nENV API_TOKEN=abc123 PORT=80\nENV DB_PASSWORD hunter two\nARG NPM_TOKEN="a b"\nRUN git clone https://me:pw1@host/r\n';
  const hidden = hideSecrets(own);
  assert.equal(hidden, 'FROM x\nENV API_TOKEN=*** PORT=80\nENV DB_PASSWORD ***\nARG NPM_TOKEN=***\nRUN git clone https://me:***@host/r\n');
  assert.equal(hideSecrets(hidden), hidden);
  for (const same of ['ENV API_KEY=$KEY', 'RUN pip install tokenizers==0.15', 'ENV TOKENIZERS_PARALLELISM=false', 'RUN --mount=type=secret,id=npm_token x', 'FROM node:22@sha256:abc'])
    assert.equal(hideSecrets(same), same);
  assert.equal(hideSecrets('ENV DB_PASS=a AWS_ACCESS_KEY_ID=b BYPASS=c'), 'ENV DB_PASS=*** AWS_ACCESS_KEY_ID=*** BYPASS=c');
  assert.equal(restoreSecrets(hidden, own), own);
  assert.equal(restoreSecrets('RUN echo API_TOKEN=***', own), 'RUN echo API_TOKEN=***');
});
