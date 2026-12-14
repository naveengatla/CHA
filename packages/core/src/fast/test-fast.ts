import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fast, FastInput, HEADER } from './index';
import { score } from './score';
import { LOCK_CASES, LockCase, withoutLockCopy } from './lock-cases';
import { parseDockerfile } from '../understand/dockerfile';
import { loadProfiles } from '../knowledge/profiles';

const profiles = loadProfiles();
const P = (id: string) => profiles.find(p => p.id === id)!;
const DIGEST = 'sha256:' + 'd'.repeat(64);
const resolve = async () => DIGEST;
const offline = async () => null;

function input(dockerfileText: string, profileId: string | null, files: Record<string, string> = {}, user = 'root'): FastInput {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-fast-'));
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(root, f), c);
  return { root, dockerfileText, dockerfile: parseDockerfile(dockerfileText), profile: profileId ? P(profileId) : null, user };
}

const NODE_DF = 'FROM node:22\nWORKDIR /app\nCOPY package.json ./\nRUN npm install\nCOPY . .\nEXPOSE 3000\nCMD ["npm", "start"]\n';
const NODE_PKG = { 'package.json': '{"scripts":{"start":"node server.js"}}' };

test('node: single stage is split into build + distroless runtime with CMD as the script', async () => {
  const r = await fast(input(NODE_DF, 'node-web', NODE_PKG), { preferDistroless: true }, resolve);
  const df = r.proposed;
  assert.match(df, new RegExp(`FROM node:22@${DIGEST} AS build`));
  assert.match(df, /RUN npm prune --omit=dev/);
  assert.match(df, /FROM gcr\.io\/distroless\/nodejs22-debian13:nonroot@sha256:d{64}/);
  assert.match(df, /COPY --from=build --chown=65532:65532 \/app \/app/);
  assert.match(df, /EXPOSE 3000/);
  assert.match(df, /CMD \["server\.js"\]/);
  assert.ok(r.changes.every(c => c.tested === false));
  assert.ok(r.changes.some(c => c.rule === 'multi-stage' && c.applied));
});

test('node: with distroless turned off, the runtime is the slim image running as the node user', async () => {
  const r = await fast(input(NODE_DF, 'node-web', NODE_PKG), { preferDistroless: false }, resolve);
  assert.match(r.proposed, /FROM node:22-trixie-slim@sha256/);
  assert.match(r.proposed, /USER node/);
  assert.match(r.proposed, /CMD \["node", "server\.js"\]/);
});

test('node: a start script that is not plain `node file` keeps slim + the original CMD', async () => {
  const r = await fast(input(NODE_DF, 'node-web', { 'package.json': '{"scripts":{"start":"next start"}}' }), { preferDistroless: true }, resolve);
  assert.match(r.proposed, /FROM node:22-trixie-slim/);
  assert.match(r.proposed, /CMD \["npm", "start"\]/);
});

test('node: an end-of-life major is offered as a separate upgrade, not applied', async () => {
  const r = await fast(input(NODE_DF.replace('node:22', 'node:20'), 'node-web', NODE_PKG), { preferDistroless: true }, resolve);
  const up = r.changes.find(c => c.rule === 'major-upgrade')!;
  assert.equal(up.applied, false);
  assert.match(up.title, /20.*24/);
  assert.match(r.proposed, /FROM node:20@/);
  assert.doesNotMatch(r.proposed, /distroless\/nodejs20/);
});

test('python: runtime OS packages are kept (minus build tools), so the runtime is slim, non-root', async () => {
  const df = 'FROM python:3.12.4\nWORKDIR /srv\nRUN apt-get update && apt-get install -y gcc libpq-dev curl\nCOPY requirements.txt .\nRUN pip install -r requirements.txt\nCOPY . .\nCMD ["gunicorn", "app:app"]\n';
  const r = await fast(input(df, 'python-web', { 'requirements.txt': 'flask\npsycopg2' }), { preferDistroless: true }, resolve);
  const runtime = r.proposed.split(/^FROM /m)[2];
  assert.match(r.proposed, /FROM python:3\.12@sha256:d{64} AS build/);
  assert.match(runtime, /^python:3\.12-slim@/);
  assert.match(runtime, /apt-get install -y --no-install-recommends libpq-dev/);
  assert.doesNotMatch(runtime, /gcc|curl/);
  assert.match(runtime, /COPY --from=build \/usr\/local\/lib\/python3\.12\/site-packages \/usr\/local\/lib\/python3\.12\/site-packages/);
  assert.match(runtime, /USER 10001/);
  assert.match(r.proposed, /pip install --no-cache-dir -r requirements\.txt/);
});

test('go: binary copied onto distroless static', async () => {
  const df = 'FROM golang:1.23.2\nWORKDIR /src\nCOPY . .\nRUN go build -o /out/server ./cmd/server\nEXPOSE 8080\nENTRYPOINT ["/out/server"]\n';
  const r = await fast(input(df, 'go-static', { 'go.mod': 'module x\ngo 1.23' }), { preferDistroless: true }, resolve);
  assert.match(r.proposed, /FROM golang:1\.23@sha256:d{64} AS build/);
  assert.match(r.proposed, /ENV CGO_ENABLED=0/);
  assert.match(r.proposed, /FROM gcr\.io\/distroless\/static-debian13:nonroot/);
  assert.match(r.proposed, /COPY --from=build \/out\/server \/app\/server/);
  assert.match(r.proposed, /ENTRYPOINT \["\/app\/server"\]/);
});

test('java: fat jar onto distroless java of the same LTS major', async () => {
  const df = 'FROM maven:3.9-eclipse-temurin-21\nWORKDIR /build\nCOPY . .\nRUN mvn -q package\nCMD ["java", "-jar", "target/app.jar"]\n';
  const r = await fast(input(df, 'java-service', { 'pom.xml': '<project/>' }), { preferDistroless: true }, resolve);
  assert.match(r.proposed, /FROM gcr\.io\/distroless\/java21-debian13:nonroot/);
  assert.match(r.proposed, /COPY --from=build \/build\/target\/app\.jar \/app\/app\.jar/);
  assert.match(r.proposed, /CMD \["\/app\/app\.jar"\]/);
});

test('ML/GPU is hardened in place: no split, base pinned, non-root, caches cleaned', async () => {
  const df = 'FROM pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime\nRUN pip install transformers\nCMD python serve.py\n';
  const r = await fast(input(df, 'ml-gpu'), { preferDistroless: true }, resolve);
  assert.equal(r.proposed.match(/^FROM /gm)!.length, 1);
  assert.match(r.proposed, /pip install --no-cache-dir transformers/);
  assert.match(r.proposed, /useradd -l --uid 10001[^\n]*\nUSER 10001\n/);
  assert.match(r.proposed, /CMD \["python", "serve\.py"\]/);
  assert.ok(!r.changes.some(c => c.rule === 'multi-stage'));
});

test('an already multi-stage Dockerfile is hardened in place, stage FROMs left alone', async () => {
  const df = 'FROM node:22 AS deps\nRUN npm ci\nFROM deps AS build\nRUN npm run build\nFROM node:22-slim\nCOPY --from=build /app /app\nCMD ["node","/app/server.js"]\n';
  const r = await fast(input(df, 'node-web', NODE_PKG), { preferDistroless: true }, resolve);
  assert.match(r.proposed, /FROM deps AS build/);
  assert.match(r.proposed, /FROM node:22-slim@sha256:d{64}/);
  assert.match(r.proposed, /USER node/);
});

test('offline: digests are not added and a change says the digest was not checked', async () => {
  const r = await fast(input(NODE_DF, 'node-web', NODE_PKG), { preferDistroless: true }, offline);
  assert.doesNotMatch(r.proposed, /@sha256/);
  assert.ok(r.changes.some(c => c.rule === 'pin-base' && /not checked/.test(c.reason)));
});

test('a .dockerignore is proposed when the project has none', async () => {
  const r = await fast(input(NODE_DF, 'node-web', NODE_PKG), { preferDistroless: true }, resolve);
  assert.match(r.extraFiles['.dockerignore'], /node_modules/);
  assert.match(r.extraFiles['.dockerignore'], /\.env/);
});

test('inPlace keeps a recognised single-stage Dockerfile in one stage (the "refreshed" candidate)', async () => {
  const r = await fast(input(NODE_DF, 'node-web', NODE_PKG), { preferDistroless: true, inPlace: true }, resolve);
  assert.equal(r.proposed.match(/^FROM /gm)!.length, 1);
  assert.match(r.proposed, /USER node/);
  assert.ok(!r.changes.some(c => c.rule === 'multi-stage'));
});

test('an unknown workload is hardened in place and nothing is removed', async () => {
  const r = await fast(input('FROM ruby:3.3\nCMD ["ruby","app.rb"]\n', null), { preferDistroless: true }, resolve);
  assert.equal(r.proposed.match(/^FROM /gm)!.length, 1);
  assert.match(r.proposed, /FROM ruby:3\.3@sha256/);
});

const froms = (s: string) => s.match(/^FROM /gm)!.length;

test('no split when the start command cannot be carried over (ENTRYPOINT-only node, shell-form python CMD)', async () => {
  const a = await fast(input('FROM node:22\nWORKDIR /app\nCOPY . .\nENTRYPOINT ["node","server.js"]\n', 'node-web', NODE_PKG), { preferDistroless: true }, resolve);
  assert.equal(froms(a.proposed), 1);
  const b = await fast(input('FROM python:3.12\nWORKDIR /app\nCOPY . .\nCMD gunicorn -b 0.0.0.0:$PORT app:app\n', 'python-web'), { preferDistroless: true }, resolve);
  assert.equal(froms(b.proposed), 1);
  assert.doesNotMatch(a.proposed + b.proposed, /CMD \[\]/);
});

test('no split without an absolute WORKDIR', async () => {
  const r = await fast(input('FROM golang:1.23\nCOPY . .\nRUN go build -o server .\nCMD ["./server"]\n', 'go-static'), { preferDistroless: true }, resolve);
  assert.equal(froms(r.proposed), 1);
});

test('Alpine Python splits onto the same minor on Alpine (musl both sides), never Debian', async () => {
  const r = await fast(input('FROM python:3.12-alpine\nWORKDIR /app\nRUN apk add --no-cache gcc libpq\nCOPY . .\nCMD ["python","app.py"]\n', 'python-web'), { preferDistroless: true }, resolve);
  assert.equal(froms(r.proposed), 2);
  const runtime = r.proposed.split(/^FROM /m).pop()!;
  assert.match(runtime, /^python:3\.12-alpine@sha256:d{64}/);
  assert.match(runtime, /^RUN apk add --no-cache libpq$/m);
  assert.match(runtime, /^RUN addgroup -S -g 10001 app && adduser -S -D -H -u 10001 -G app app$/m);
  assert.match(runtime, /^USER 10001$/m);
  assert.doesNotMatch(r.proposed, /apt-get|distroless/);
});

test('an apk --virtual build group removed again by apk del never reaches the Alpine runtime', async () => {
  for (const add of ['--virtual .build-deps', '-t .build-deps', '--repository https://dl-cdn.alpinelinux.org/alpine/edge/main --virtual .build-deps']) {
    const df = `FROM python:3.12-alpine\nWORKDIR /app\nCOPY . .\nRUN apk add --no-cache ${add} gcc musl-dev libffi-dev && pip install -r requirements.txt && apk del .build-deps\nRUN apk add --no-cache -X https://example.org/repo libpq build-base linux-headers\nCMD ["python","app.py"]\n`;
    const r = await fast(input(df, 'python-web'), { preferDistroless: false, quick: true }, resolve);
    const runtime = r.proposed.split(/^FROM /m).pop()!;
    assert.match(runtime, /^RUN apk add --no-cache libpq$/m, add);
    assert.doesNotMatch(runtime, /build-deps|gcc|musl-dev|libffi-dev|https:|build-base|linux-headers/, add);
  }
});

test('Alpine Node splits onto node:{major}-alpine as the node user; offline the tag is kept', async () => {
  const df = 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nCMD ["node","server.js"]\n';
  for (const s of [{ preferDistroless: true }, { preferDistroless: false, quick: true }]) {
    const r = await fast(input(df, 'node-web', NODE_PKG), s, resolve);
    const runtime = r.proposed.split(/^FROM /m).pop()!;
    assert.match(runtime, /^node:22-alpine@sha256:d{64}/);
    assert.match(runtime, /^USER node$/m);
    assert.match(runtime, /^CMD \["node", "server\.js"\]$/m);
    assert.doesNotMatch(r.proposed, /apt-get|distroless/);
  }
  const off = await fast(input(df, 'node-web', NODE_PKG), { preferDistroless: false, quick: true }, offline);
  assert.match(off.proposed, /^FROM node:22-alpine$/m);
});

test('a shell-script start splits onto slim with ENTRYPOINT/CMD kept exactly, never distroless', async () => {
  const df = 'FROM node:22\nWORKDIR /app\nCOPY . .\nRUN npm ci\nENTRYPOINT ["./entrypoint.sh"]\nCMD ["serve"]\n';
  for (const s of [{ preferDistroless: true }, { preferDistroless: false, quick: true }]) {
    const r = await fast(input(df, 'node-web', NODE_PKG), s, resolve);
    const runtime = r.proposed.split(/^FROM /m).pop()!;
    assert.match(runtime, /^node:22-trixie-slim@sha256:d{64}/);
    assert.match(runtime, /^COPY --from=build --chown=node:node \/app \/app$/m);
    assert.match(runtime, /^ENTRYPOINT \["\.\/entrypoint\.sh"\]\nCMD \["serve"\]$/m);
    assert.ok(r.changes.some(c => c.rule === 'multi-stage' && c.applied));
    assert.doesNotMatch(r.proposed, /distroless/);
  }
  for (const ep of ['["/app/start.sh"]', '["sh", "start.sh"]']) {
    const r = await fast(input(`FROM python:3.12\nWORKDIR /app\nCOPY . .\nENTRYPOINT ${ep}\n`, 'python-web'), { preferDistroless: true }, resolve);
    assert.match(r.proposed.split(/^FROM /m).pop()!, new RegExp(`^python:3\\.12-slim@[^\\n]+[\\s\\S]*^ENTRYPOINT ${ep.replace(/[[\]./]/g, '\\$&')}$`, 'm'), ep);
  }
  // A start script that switches users itself needs root at start: not split, and says why.
  for (const tool of ['exec gosu app "$@"', 'chown -R app /data\nexec su-exec app "$@"']) {
    const r = await fast(input('FROM node:22\nWORKDIR /app\nCOPY . .\nENTRYPOINT ["./docker-entrypoint.sh"]\n', 'node-web', { ...NODE_PKG, 'docker-entrypoint.sh': `#!/bin/sh\n${tool}\n` }), { preferDistroless: false, quick: true }, resolve);
    assert.equal(froms(r.proposed), 1, tool);
    assert.equal(r.changes.find(c => c.rule === 'not-split')?.title, 'Not split into build and runtime stages: the start script switches users itself');
  }
  // A start script that waits with curl keeps curl in the runtime.
  const waits = await fast(input('FROM node:22\nWORKDIR /app\nRUN apt-get update && apt-get install -y curl\nCOPY . .\nENTRYPOINT ["./start.sh"]\n', 'node-web', { ...NODE_PKG, 'start.sh': '#!/bin/sh\nuntil curl -fs http://db:5432; do sleep 1; done\nexec node server.js\n' }), { preferDistroless: false, quick: true }, resolve);
  assert.match(waits.proposed.split(/^FROM /m).pop()!, /^RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf/m);
  // A script outside the app folder is not copied into the runtime: no split.
  const out = await fast(input('FROM node:22\nWORKDIR /app\nCOPY . .\nENTRYPOINT ["/usr/local/bin/start.sh"]\n', 'node-web', NODE_PKG), { preferDistroless: true }, resolve);
  assert.equal(froms(out.proposed), 1);
});

test('when the digest lookup fails, the original reference is kept exactly', async () => {
  const d = 'node:20.11.1@sha256:' + 'a'.repeat(64);
  const r = await fast(input(`FROM ${d}\nCMD ["node","x.js"]\n`, null), { preferDistroless: true }, offline);
  assert.match(r.proposed, new RegExp(`FROM ${d.replace(/[.]/g, '\.')}`));
});

test('tags with non-version suffixes are never rewritten into tags that do not exist', async () => {
  const r = await fast(input('FROM eclipse-temurin:17.0.9_9-jre\nCMD ["java","-version"]\n', null), { preferDistroless: true }, resolve);
  assert.match(r.proposed, /FROM eclipse-temurin:17\.0\.9_9-jre@sha256/);
});

test('OS updates only for bases known to use apt (or apk); none for UBI / Amazon Linux', async () => {
  const ubi = await fast(input('FROM registry.access.redhat.com/ubi9/ubi:9.4\nCMD ["x"]\n', null), { preferDistroless: true }, resolve);
  const corretto = await fast(input('FROM amazoncorretto:21\nCMD ["java","-version"]\n', null), { preferDistroless: true }, resolve);
  assert.doesNotMatch(ubi.proposed + corretto.proposed, /apt-get|apk /);
  const deb = await fast(input('FROM debian:12\nCMD ["x"]\n', null), { preferDistroless: true }, resolve);
  assert.match(deb.proposed, /apt-get -y upgrade/);
});

test('the proposed .dockerignore never excludes something the Dockerfile copies', async () => {
  const r = await fast(input('FROM eclipse-temurin:21-jre\nCOPY target/app.jar /app.jar\nCOPY dist ./dist\nCMD ["java","-jar","/app.jar"]\n', null), { preferDistroless: true }, resolve);
  const lines = r.extraFiles['.dockerignore'].split('\n');
  assert.ok(!lines.includes('target') && !lines.includes('dist'));
  assert.ok(lines.includes('.env'));
});

test('an explicit USER root left at the end is switched back to an ordinary user (Kubeflow notebook images: jovyan)', async () => {
  const df = 'FROM kubeflownotebookswg/jupyter-pytorch:v1.9.2\nUSER root\nRUN apt-get update && apt-get install -y curl\nWORKDIR /app\nCOPY train.py .\nCMD ["python", "/app/train.py"]\n';
  const r = await fast(input(df, 'ml-gpu'), { preferDistroless: true }, offline);
  assert.match(r.proposed, /USER jovyan\nCMD \["python", "\/app\/train.py"\]/);
  assert.ok(r.changes.some(c => c.rule === 'non-root' && c.applied));
  const plain = await fast(input('FROM ubuntu:24.04\nUSER root\nCMD ["sleep", "1"]\n', null), { preferDistroless: true }, offline);
  assert.match(plain.proposed, /useradd -l --uid 10001[^\n]*\nUSER 10001\nCMD/);
});

test('Kubeflow notebook images are recognised as ML (patch and harden only) even without torch in the manifests', () => {
  const { matchProfile } = require('../knowledge/profiles');
  const p = matchProfile({ files: [], text: '', baseImages: ['kubeflownotebookswg/jupyter-scipy:v1.9.2'] }, profiles);
  assert.equal(p?.id, 'ml-gpu');
});

const GO_PATH_DF = 'FROM golang:1.23\nWORKDIR /src\nCOPY . .\nRUN go build -o /usr/local/bin/inventory .\nEXPOSE 8080\nCMD ["inventory"]\n';

test('go binary started by name is copied from where `go build -o` wrote it', async () => {
  const r = await fast(input(GO_PATH_DF, 'go-static'), { preferDistroless: true }, resolve);
  assert.match(r.proposed, /COPY --from=build \/usr\/local\/bin\/inventory \/app\/inventory/);
  assert.doesNotMatch(r.proposed, /\/src\/inventory/);
});

test('go install puts the binary in /go/bin; an unknown location means no split', async () => {
  const inst = await fast(input('FROM golang:1.23\nWORKDIR /src\nCOPY . .\nRUN go install .\nCMD ["inventory"]\n', 'go-static'), { preferDistroless: true }, resolve);
  assert.match(inst.proposed, /COPY --from=build \/go\/bin\/inventory \/app\/inventory/);
  const unknown = await fast(input('FROM golang:1.23\nWORKDIR /src\nCOPY . .\nRUN make\nCMD ["inventory"]\n', 'go-static'), { preferDistroless: true }, resolve);
  assert.equal(froms(unknown.proposed), 1);
});

test('no RUN is added to shell-less bases (chiseled, Chainguard, DHI)', async () => {
  for (const b of ['mcr.microsoft.com/dotnet/aspnet:8.0-noble-chiseled', 'cgr.dev/chainguard/python:latest', 'dhi.io/node:22']) {
    const r = await fast(input(`FROM ${b}\nCOPY app /app\nCMD ["/app/x"]\n`, null), { preferDistroless: true }, resolve);
    assert.doesNotMatch(r.proposed, /^RUN /m, b);
  }
});

test('chiseled .NET is already non-root; other .NET images use the built-in app user', async () => {
  const ch = await fast(input('FROM mcr.microsoft.com/dotnet/aspnet:8.0-noble-chiseled\nCOPY app /app\nENTRYPOINT ["dotnet","/app/x.dll"]\n', null), { preferDistroless: true }, resolve);
  assert.doesNotMatch(ch.proposed, /^USER /m);
  const asp = await fast(input('FROM mcr.microsoft.com/dotnet/aspnet:8.0\nCOPY app /app\nENTRYPOINT ["dotnet","/app/x.dll"]\n', null), { preferDistroless: true }, resolve);
  assert.match(asp.proposed, /^USER \$APP_UID$/m);
});

const SECRET_DF = 'FROM python:3.12\nENV AWS_SECRET_ACCESS_KEY=abc123 DB_PASSWORD=hunter2 APP_MODE=prod\nARG GITHUB_TOKEN\nADD https://example.com/tool.tar.gz /opt/\nWORKDIR /app\nCOPY . .\nRUN pip install -r requirements.txt\nCMD gunicorn -b 0.0.0.0:8000 app:app\n';

test('secret-looking ENV values are flagged and never copied into the runtime stage', async () => {
  const r = await fast(input(SECRET_DF, 'python-web'), { preferDistroless: true }, resolve);
  const runtime = r.proposed.split(/^FROM /m)[2];
  assert.doesNotMatch(runtime, /AWS_SECRET_ACCESS_KEY|DB_PASSWORD|hunter2/);
  assert.match(runtime, /ENV APP_MODE=prod/);
  const s = r.changes.filter(c => c.rule === 'secrets');
  assert.ok(s.some(c => /AWS_SECRET_ACCESS_KEY/.test(c.title) && /DB_PASSWORD/.test(c.title)));
  assert.ok(s.some(c => /GITHUB_TOKEN/.test(c.title)));
});

test('files added outside the app folder and remote ADD without --checksum are flagged', async () => {
  const r = await fast(input(SECRET_DF, 'python-web'), { preferDistroless: true }, resolve);
  assert.ok(r.changes.some(c => c.rule === 'not-copied' && /\/opt/.test(c.title) && !c.applied));
  assert.ok(r.changes.some(c => c.rule === 'add-checksum' && !c.applied));
});

test('a shell-form CMD turned into exec form by a split is listed', async () => {
  const r = await fast(input(SECRET_DF, 'python-web'), { preferDistroless: true }, resolve);
  assert.ok(r.changes.some(c => c.rule === 'exec-form'));
});

test('the .dockerignore content is shown in the text output', async () => {
  const { formatFast } = require('../cli');
  const r = await fast(input(NODE_DF, 'node-web', NODE_PKG), { preferDistroless: true }, resolve);
  assert.match(formatFast(r), /\.dockerignore[\s\S]*node_modules/);
});

test('a draft that already follows the rules gets no phantom changes', async () => {
  const df = `FROM node:22@${DIGEST}\nWORKDIR /app\nCOPY . .\nRUN npm ci --omit=dev\nUSER node\nCMD ["node", "server.js"]\n`;
  const s = { preferDistroless: true, inPlace: true }, files = { ...NODE_PKG, '.dockerignore': 'node_modules\n' };
  const first = await fast(input(df, 'node-web', files, 'node'), s, resolve);
  assert.deepEqual(first.changes.map(c => c.rule), ['os-updates', 'setuid']);
  assert.deepEqual(first.changes.filter(c => !c.applied).map(c => c.rule), []);
  // With those two fixes taken there is nothing left to say.
  const { formatFast } = require('../cli');
  const again = await fast(input(first.proposed, 'node-web', files, 'node'), s, resolve);
  assert.deepEqual(again.changes.map(c => c.rule), []);
  assert.match(formatFast(again), /already follows/);
});

test('two stages on the same base list the pin once', async () => {
  const df = 'FROM python:3.11 AS build\nRUN pip install x\nFROM python:3.11\nCOPY --from=build /a /a\nUSER 1000\nCMD ["python","a.py"]\n';
  const r = await fast(input(df, 'python-web'), { preferDistroless: true }, resolve);
  assert.equal(r.changes.filter(c => c.rule === 'pin-base').length, 1);
});

test('moving to a different tag is called a change, not a pin', async () => {
  const r = await fast(input('FROM maven:3.9.9-eclipse-temurin-21\nCMD ["java","-version"]\n', null), { preferDistroless: true }, resolve);
  const c = r.changes.find(c => c.rule === 'pin-base')!;
  assert.match(c.title, /^Change maven:3\.9\.9-eclipse-temurin-21 to maven:3\.9-eclipse-temurin-21/);
});

test('when the compatible tag does not exist, the exact tag is pinned instead', async () => {
  const only = async (ref: string) => (ref === 'pytorch/pytorch:2.5.1-cuda12.4-cudnn9-devel' ? DIGEST : null);
  const r = await fast(input('FROM pytorch/pytorch:2.5.1-cuda12.4-cudnn9-devel\nCMD ["python","a.py"]\n', 'ml-gpu'), { preferDistroless: true }, only);
  assert.match(r.proposed, new RegExp(`FROM pytorch/pytorch:2\.5\.1-cuda12\.4-cudnn9-devel@${DIGEST}`));
});

test('Kubeflow notebook images get OS patches as root, then switch back to jovyan', async () => {
  const df = 'FROM kubeflownotebookswg/jupyter-pytorch:v1.9.0\nCOPY train.py /home/jovyan/\nCMD ["python", "train.py"]\n';
  const r = await fast(input(df, 'ml-gpu'), { preferDistroless: true }, offline);
  assert.match(r.proposed, /FROM kubeflownotebookswg\/jupyter-pytorch:v1\.9\.0\nUSER root\nRUN apt-get update && apt-get -y upgrade[^\n]*\nRUN find[^\n]*\nUSER jovyan\n/);
});

const DOTNET_DF = 'FROM mcr.microsoft.com/dotnet/sdk:8.0 AS build\nWORKDIR /src\nCOPY . .\nRUN dotnet publish -c Release -o /app\nFROM mcr.microsoft.com/dotnet/aspnet:8.0\nWORKDIR /app\nCOPY --from=build /app .\nENV ASPNETCORE_URLS=http://+:80\nEXPOSE 80\nENTRYPOINT ["dotnet", "Api.dll"]\n';

test('quick: a .NET image on Azure Linux gets no apt or useradd line (it has no apt)', async () => {
  const r = await fast(input(DOTNET_DF.replace('aspnet:8.0', 'aspnet:8.0-azurelinux3.0'), 'dotnet-web'), { preferDistroless: false, quick: true }, offline);
  assert.match(r.proposed, /^FROM mcr\.microsoft\.com\/dotnet\/aspnet:8\.0-azurelinux3\.0$/m);
  assert.doesNotMatch(r.proposed, /apt-get|useradd/);
});

test('.NET ships on the chiseled runtime; port 80 gets a suggestion, not a silent change', async () => {
  const r = await fast(input(DOTNET_DF, 'dotnet-web'), { preferDistroless: true }, resolve);
  assert.match(r.proposed, /FROM mcr\.microsoft\.com\/dotnet\/aspnet:8\.0-noble-chiseled@sha256/);
  assert.doesNotMatch(r.proposed, /^RUN apt|^USER /m);
  assert.ok(r.changes.some(c => c.rule === 'port-8080' && !c.applied));
  const keep = await fast(input(DOTNET_DF, 'dotnet-web'), { preferDistroless: true, inPlace: true }, resolve);
  assert.match(keep.proposed, /FROM mcr\.microsoft\.com\/dotnet\/aspnet:8\.0@sha256/);
  assert.match(keep.proposed, /^USER \$APP_UID$/m);
});

test('a CPU ML app on a python image moves to the same Python on slim (two stages)', async () => {
  const df = 'FROM python:3.11\nWORKDIR /app\nCOPY requirements.txt .\nRUN pip install -r requirements.txt\nCOPY . .\nEXPOSE 8000\nCMD ["uvicorn", "app:app", "--host", "0.0.0.0"]\n';
  const r = await fast(input(df, 'ml-gpu', { 'requirements.txt': 'torch==2.5.1\nfastapi' }), { preferDistroless: true }, resolve);
  assert.match(r.proposed, /FROM python:3\.11-slim@/);
  assert.match(r.proposed, /COPY --from=build \/usr\/local\/lib\/python3\.11\/site-packages/);
  assert.doesNotMatch(r.proposed, /distroless/);
});

test('a CUDA -devel base gets a -runtime suggestion (not applied: JIT builds need the compiler)', async () => {
  const r = await fast(input('FROM pytorch/pytorch:2.5.1-cuda12.4-cudnn9-devel\nCMD ["python","a.py"]\n', 'ml-gpu'), { preferDistroless: true }, offline);
  const c = r.changes.find(c => c.rule === 'runtime-variant')!;
  assert.match(c.title, /2\.5\.1-cuda12\.4-cudnn9-runtime/);
  assert.equal(c.applied, false);
});

test('a final stage that already upgrades its OS packages gets no second upgrade', async () => {
  const kf = 'FROM kubeflownotebookswg/jupyter-pytorch:v1.9.0\nUSER root\nRUN apt-get update && apt-get -y upgrade && rm -rf /var/lib/apt/lists/*\nUSER jovyan\nCOPY train.py /home/jovyan/\nCMD ["python", "train.py"]\n';
  const r = await fast(input(kf, 'ml-gpu'), { preferDistroless: true }, offline);
  assert.equal(r.proposed.match(/apt-get -y upgrade/g)!.length, 1);
  assert.equal(r.proposed.match(/^USER root$/gm)!.length, 1);
  assert.ok(!r.changes.some(c => c.rule === 'os-updates'));
});

test('a Go build on an older toolchain gets a "newest Go" suggestion, never applied', async () => {
  const r = await fast(input(GO_PATH_DF, 'go-static'), { preferDistroless: true }, resolve);
  const c = r.changes.find(c => c.rule === 'go-toolchain')!;
  assert.equal(c.applied, false);
  assert.match(r.proposed, /FROM golang:1\.23/);
});

test('refreshing an existing digest says "Update the digest", not "Pin"', async () => {
  const df = `FROM node:22@sha256:${'1'.repeat(64)}\nCMD ["node","a.js"]\n`;
  const r = await fast(input(df, 'node-web'), { preferDistroless: false, inPlace: true }, resolve);
  assert.ok(r.changes.some(c => c.rule === 'pin-refresh' && /^Update the digest of node:22/.test(c.title)));
  assert.ok(!r.changes.some(c => c.rule === 'pin-base'));
});

// ---- Quick harden rules G23-G26 ----

const LOCK = { 'package.json': '{"scripts":{"start":"node server.js"}}', 'package-lock.json': '{}' };
const SETUID = /RUN find \/ -xdev -perm \/6000 -type f -exec chmod a-s \{\} \+ \|\| true/g;

test('quick: npm install becomes npm ci when package-lock.json exists', async () => {
  const r = await fast(input(NODE_DF, 'node-web', LOCK), { preferDistroless: false, quick: true }, resolve);
  assert.match(r.proposed, /RUN npm ci\b/);
  assert.doesNotMatch(r.proposed, /npm install/);
  assert.ok(r.changes.some(c => c.rule === 'lockfile-install' && c.applied));
});

test('quick: npm install stays without a lock file', async () => {
  const r = await fast(input(NODE_DF, 'node-web', NODE_PKG), { preferDistroless: false, quick: true }, resolve);
  assert.match(r.proposed, /RUN npm install/);
  assert.ok(!r.changes.some(c => c.rule === 'lockfile-install'));
});

test('quick: the slim runtime gets the setuid strip once; distroless never', async () => {
  const r = await fast(input(NODE_DF, 'node-web', LOCK), { preferDistroless: false, quick: true }, resolve);
  assert.equal(r.proposed.match(SETUID)?.length, 1);
  assert.ok(r.changes.some(c => c.rule === 'setuid' && c.applied));
  const d = await fast(input(NODE_DF, 'node-web', LOCK), { preferDistroless: true }, resolve);
  assert.match(d.proposed, /distroless/);
  assert.doesNotMatch(d.proposed, /perm \/6000/);
  const g = await fast(input('FROM gcr.io/distroless/static-debian13:nonroot\nCOPY app /app\nCMD ["/app"]\n', null), { preferDistroless: false }, resolve);
  assert.doesNotMatch(g.proposed, /perm \/6000/);
});

test('quick: Amazon Linux 2023 gets a numeric user, no useradd, and says why the setuid strip is skipped', async () => {
  const r = await fast(input('FROM amazonlinux:2023\nRUN dnf install -y python3\nCMD ["python3","app.py"]\n', null), { preferDistroless: false, quick: true }, resolve);
  assert.match(r.proposed, /^USER 10001/m);
  assert.match(r.proposed, /^RUN dnf -y upgrade && dnf clean all$/m);
  assert.doesNotMatch(r.proposed, /useradd/);
  assert.doesNotMatch(r.proposed, /find \//);
  const c = r.changes.find(c => c.rule === 'setuid')!;
  assert.equal(c.title, 'Setuid strip skipped: the base has no find');
  assert.equal(c.applied, false);
});

test('quick: non-root language images (ubi9/python-311, Chainguard -dev) get no OS update line', async () => {
  for (const b of ['registry.access.redhat.com/ubi9/python-311', 'cgr.dev/chainguard/node:latest-dev']) {
    const r = await fast(input(`FROM ${b}\nCMD ["app"]\n`, null), { preferDistroless: false, quick: true }, resolve);
    assert.doesNotMatch(r.proposed, /upgrade/, b);
  }
});

test('quick: EXPOSE 80 as a non-root user is suggested, not applied', async () => {
  const r = await fast(input('FROM node:22\nUSER node\nEXPOSE 80\nCMD ["node", "a.js"]\n', null, {}, 'node'), { preferDistroless: false, quick: true }, resolve);
  const c = r.changes.find(c => c.rule === 'port-1024')!;
  assert.equal(c.applied, false);
  assert.match(r.proposed, /EXPOSE 80\n/);
});

test('quick: COPY --chown to the app user suggests root-owned files, not applied', async () => {
  const r = await fast(input('FROM node:22\nCOPY --chown=node:node . /app\nUSER node\nCMD ["node", "/app/a.js"]\n', null, {}, 'node'), { preferDistroless: false, quick: true }, resolve);
  assert.equal(r.changes.find(c => c.rule === 'root-owned-app')!.applied, false);
  assert.match(r.proposed, /--chown=node:node/);
});

test('quick never proposes distroless', async () => {
  const r = await fast(input(NODE_DF, 'node-web', NODE_PKG), { preferDistroless: true, quick: true }, resolve);
  const last = r.proposed.split(/^FROM /m).pop()!;
  assert.match(last, /^node:22-trixie-slim@/);
  assert.doesNotMatch(r.proposed, /distroless/);
});

test('quick: COPY package.json gets the lock file added before npm ci', async () => {
  const r = await fast(input(NODE_DF, 'node-web', LOCK), { preferDistroless: false, quick: true }, resolve);
  assert.match(r.proposed, /COPY package\.json package-lock\.json \.\/\nRUN npm ci/);
});

test('quick: COPY package*.json already brings the lock file; the COPY is untouched', async () => {
  const df = NODE_DF.replace('COPY package.json ./', 'COPY package*.json ./');
  const r = await fast(input(df, 'node-web', LOCK), { preferDistroless: false, quick: true }, resolve);
  assert.match(r.proposed, /COPY package\*\.json \.\/\nRUN npm ci/);
  assert.doesNotMatch(r.proposed, /package-lock\.json/);
});

test('quick: no COPY of package files before npm install leaves it alone and suggests', async () => {
  const df = 'FROM node:22\nWORKDIR /app\nCOPY app.js ./\nRUN npm install\nCMD ["node", "app.js"]\n';
  const r = await fast(input(df, null, LOCK), { preferDistroless: false, quick: true }, resolve);
  assert.match(r.proposed, /RUN npm install/);
  assert.equal(r.changes.find(c => c.rule === 'lockfile-install')!.applied, false);
});

const lockFiles = (c: LockCase) => ({ [c.manifest]: '{}', [c.lock]: '', ...c.extra });
for (const c of LOCK_CASES) {
  test(`quick: ${c.name} lock file copied -> ${c.applied ? 'rewritten and widened' : 'suggestion only'}`, async () => {
    const r = await fast(input(c.df, null, lockFiles(c)), { preferDistroless: false, quick: true }, resolve);
    assert.match(r.proposed, c.want);
    const ch = r.changes.filter(x => x.rule === 'lockfile-install');
    assert.ok(ch.length && ch.some(x => x.applied) === c.applied, c.name);
    if (c.applied) assert.match(r.proposed, new RegExp(`COPY ${c.manifest} ${c.lock} \\./`));
  });
  test(`quick: ${c.name} lock file not copied -> suggestion naming it, install untouched`, async () => {
    const r = await fast(input(withoutLockCopy(c), null, lockFiles(c)), { preferDistroless: false, quick: true }, resolve);
    assert.match(r.proposed, new RegExp(`RUN ${c.install}\\n`));
    const ch = r.changes.find(x => x.rule === 'lockfile-install')!;
    assert.equal(ch.applied, false);
    assert.ok(ch.title.includes(c.lock));
  });
}

test('quick: the pnpm split prunes with pnpm, not npm', async () => {
  const df = 'FROM node:22\nWORKDIR /app\nCOPY package.json pnpm-lock.yaml ./\nRUN pnpm install\nCOPY . .\nCMD ["node", "server.js"]\n';
  const r = await fast(input(df, 'node-web', { 'package.json': '{"scripts":{"start":"node server.js"}}', 'pnpm-lock.yaml': '' }), { preferDistroless: false, quick: true }, resolve);
  assert.match(r.proposed, /RUN pnpm prune --prod/);
  assert.doesNotMatch(r.proposed, /\bnpm prune/);
});

test('quick: two installs sharing one COPY widen it once', async () => {
  const df = 'FROM node:22\nWORKDIR /app\nCOPY package.json ./\nRUN yarn install\nRUN yarn install --silent\nCOPY . .\nCMD ["node", "server.js"]\n';
  const r = await fast(input(df, null, { 'package.json': '{}', 'yarn.lock': '' }), { preferDistroless: false, quick: true }, resolve);
  assert.match(r.proposed, /COPY package\.json yarn\.lock \.\/\n/);
  assert.doesNotMatch(r.proposed, /yarn\.lock yarn\.lock/);
});

test('quick: uv sync keeps the dev group in place (a later pytest still works) and --no-dev is only suggested', async () => {
  const df = 'FROM python:3.12\nWORKDIR /app\nCOPY pyproject.toml uv.lock ./\nRUN uv sync\nRUN pytest\nCMD ["python", "app.py"]\n';
  const r = await fast(input(df, null, { 'pyproject.toml': '', 'uv.lock': '' }), { preferDistroless: false, quick: true }, resolve);
  assert.match(r.proposed, /RUN uv sync --locked\n/);
  assert.doesNotMatch(r.proposed, /--no-dev\n/);
  assert.ok(r.changes.some(c => /--no-dev/.test(c.title) && !c.applied));
});

test('poetry install is left as written (a later dev step still works); --only main is only suggested', async () => {
  const df = 'FROM python:3.12\nWORKDIR /app\nCOPY pyproject.toml poetry.lock ./\nRUN poetry install\nCOPY . .\nRUN poetry run pytest\nCMD ["python", "app.py"]\n';
  const r = await fast(input(df, null, { 'pyproject.toml': '', 'poetry.lock': '' }), { preferDistroless: false, quick: true }, resolve);
  assert.match(r.proposed, /RUN poetry install\n/);
  assert.doesNotMatch(r.proposed, /--only main/);
  const c = r.changes.find(c => c.rule === 'lockfile-install')!;
  assert.equal(c.applied, false);
  assert.match(c.title, /--only main/);
});

test('Bundler deployment mode is only suggested; no ENV BUNDLE_DEPLOYMENT is written', async () => {
  const df = 'FROM ruby:3.3\nWORKDIR /app\nCOPY Gemfile Gemfile.lock ./\nRUN bundle install\nCOPY . .\nCMD ["ruby", "app.rb"]\n';
  const r = await fast(input(df, null, { Gemfile: '', 'Gemfile.lock': '' }), { preferDistroless: false, quick: true }, resolve);
  assert.doesNotMatch(r.proposed, /BUNDLE_DEPLOYMENT/);
  assert.ok(r.changes.filter(c => c.rule === 'lockfile-install').every(c => !c.applied));
  assert.ok(r.changes.some(c => /BUNDLE_DEPLOYMENT/.test(c.title)));
});

test('a root Node app split onto slim records the non-root change, like Python', async () => {
  const r = await fast(input(NODE_DF, 'node-web', NODE_PKG), { preferDistroless: false, quick: true }, resolve);
  assert.match(r.proposed, /^USER node$/m);
  const c = r.changes.find(c => c.rule === 'non-root')!;
  assert.equal(c?.title, 'Run as node');
  assert.equal(c.applied, true);
});

test('quick: a yarn split adds no npm prune and suggests the yarn way', async () => {
  const df = 'FROM node:22\nWORKDIR /app\nCOPY package.json yarn.lock ./\nRUN yarn install\nCOPY . .\nCMD ["node", "server.js"]\n';
  for (const extra of [{} as Record<string, string>, { ".yarnrc.yml": "" }]) {
    const r = await fast(input(df, 'node-web', { 'package.json': '{"scripts":{"start":"node server.js"}}', 'yarn.lock': '', ...extra }), { preferDistroless: false, quick: true }, resolve);
    assert.doesNotMatch(r.proposed, /prune/);
    assert.equal(r.changes.find(c => c.rule === 'dev-deps')!.applied, false);
  }
});

test('quick: pnpm installed with npm i -g but an npm lock file still prunes with npm', async () => {
  const df = 'FROM node:22\nWORKDIR /app\nRUN npm i -g pnpm\nCOPY package.json package-lock.json ./\nRUN npm ci\nCOPY . .\nCMD ["node", "server.js"]\n';
  const r = await fast(input(df, 'node-web', LOCK), { preferDistroless: false, quick: true }, resolve);
  assert.match(r.proposed, /RUN npm prune --omit=dev/);
});

test('when Quick cannot split, a not-applied change says why', async () => {
  const why = async (df: string, profile: string | null) =>
    (await fast(input(df, profile, NODE_PKG), { preferDistroless: false, quick: true }, offline)).changes.find(c => c.rule === 'not-split');
  const noWd = await why('FROM node:22\nCOPY . .\nCMD ["node", "server.js"]\n', 'node-web');
  assert.equal(noWd?.applied, false);
  assert.equal(noWd?.title, 'Not split into build and runtime stages: no absolute WORKDIR');
  assert.equal((await why('FROM golang:1.23-alpine\nWORKDIR /src\nCOPY . .\nRUN go build -o /out/server .\nCMD ["/out/server"]\n', 'go-static'))?.title, 'Not split into build and runtime stages: Alpine base');
  assert.equal(await why('FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nCMD ["node", "server.js"]\n', 'node-web'), undefined, 'Alpine Node splits onto Alpine');
  assert.equal((await why('FROM debian:13\nWORKDIR /app\nCOPY . .\nCMD ["./run"]\n', null))?.title, 'Not split into build and runtime stages: workload not recognised');
  assert.equal(await why(NODE_DF, 'node-web'), undefined, 'split: no such change');
});

test('a curl HEALTHCHECK survives the split, rewritten for the runtime interpreter; LABEL, STOPSIGNAL and VOLUME reach the runtime', async () => {
  const py = 'FROM python:3.12\nWORKDIR /app\nLABEL org.opencontainers.image.title=web\nCOPY . .\nRUN pip install -r requirements.txt\nEXPOSE 8000\nSTOPSIGNAL SIGINT\nVOLUME /data\nHEALTHCHECK --interval=30s CMD curl -f http://localhost:8000/healthz || exit 1\nCMD ["gunicorn","app:app"]\n';
  const r = await fast(input(py, 'python-web', { 'requirements.txt': 'flask\n' }), { preferDistroless: false, quick: true }, offline);
  const runtime = r.proposed.split(/^FROM /m).pop()!;
  assert.match(runtime, /^HEALTHCHECK --interval=30s CMD \["python", "-c", "import urllib\.request; urllib\.request\.urlopen\(\\"http:\/\/localhost:8000\/healthz\\", timeout=5\)"\]$/m);
  for (const kw of ['LABEL org', 'STOPSIGNAL SIGINT', 'VOLUME /data']) assert.ok(runtime.includes(kw), kw);
  assert.ok(r.changes.some(c => c.rule === 'healthcheck' && c.applied));
  const node = NODE_DF.replace('EXPOSE 3000\n', 'EXPOSE 3000\nHEALTHCHECK CMD wget -qO- http://localhost:3000/healthz\n');
  const n = await fast(input(node, 'node-web', NODE_PKG), { preferDistroless: true }, offline);
  assert.match(n.proposed, /HEALTHCHECK CMD \["\/nodejs\/bin\/node", "-e", "fetch\(\\"http:\/\/localhost:3000\/healthz\\"\)/);
});

test('a curl HEALTHCHECK on a Go binary is left out with a reason, never silently', async () => {
  const go = 'FROM golang:1.23\nWORKDIR /src\nCOPY . .\nRUN go build -o /out/server .\nHEALTHCHECK CMD curl -f http://localhost:8080/healthz\nCMD ["/out/server"]\n';
  const r = await fast(input(go, 'go-static'), { preferDistroless: false, quick: true }, offline);
  assert.doesNotMatch(r.proposed.split(/^FROM /m).pop()!, /HEALTHCHECK/);
  const c = r.changes.find(x => x.rule === 'healthcheck')!;
  assert.equal(c.applied, false);
  assert.match(c.title, /HEALTHCHECK left out: curl is not in the runtime/);
});

const QUICK = { preferDistroless: false, quick: true };
const RUST_DF = 'FROM rust:1.82\nWORKDIR /app\nCOPY . .\nRUN cargo build --release\nEXPOSE 8080\nCMD ["./target/release/hello"]\n';
const CARGO = { 'Cargo.toml': '[package]\nname = "hello"\nversion = "0.1.0"\n', 'Cargo.lock': '' };

test('rust: split onto the build\'s Debian suite (slim) as user 10001, binary named in Cargo.toml, cargo build --locked --release on the user\'s own rust tag', async () => {
  const r = await fast(input(RUST_DF, 'rust', CARGO), QUICK, offline);
  const [, build, runtime] = r.proposed.split(/^FROM /m);
  assert.match(build, /^rust:1\.82 AS build\n/);
  assert.match(build, /^RUN cargo build --locked --release$/m);
  assert.match(runtime, /^debian:bookworm-slim\n/, 'rust:1.82 is bookworm: the runtime matches its glibc and libssl');
  const tc = r.changes.find(c => c.rule === 'rust-toolchain')!;
  assert.equal(tc.applied, false);
  assert.equal(tc.title, 'Build with the newest Rust (rust:1-trixie)');
  assert.match(runtime, /^RUN apt-get update && apt-get -y upgrade/m);
  assert.match(runtime, /^RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf/m);
  assert.match(runtime, /^RUN useradd -l --uid 10001/m);
  assert.match(runtime, /^COPY --from=build \/app\/target\/release\/hello \/usr\/local\/bin\/hello$/m);
  assert.match(runtime, /^EXPOSE 8080$/m);
  assert.match(runtime, /^USER 10001\nENTRYPOINT \["\/usr\/local\/bin\/hello"\]\n$/m);
  assert.ok(r.changes.some(c => c.rule === 'non-root' && c.title === 'Run as user 10001' && c.applied));
  assert.ok(r.changes.some(c => c.rule === 'multi-stage' && c.applied));
});

test('rust: [[bin]] name wins over [package] name and cargo run becomes the binary; no Cargo.lock, no --locked; a nameless workspace is not split', async () => {
  const df = 'FROM rust:1.82\nWORKDIR /app\nCOPY . .\nCMD ["cargo", "run", "--release", "--", "--port", "8080"]\n';
  const r = await fast(input(df, 'rust', { 'Cargo.toml': '[package]\nname = "svc"\n\n[[bin]]\nname = "server"\npath = "src/main.rs"\n' }), QUICK, offline);
  assert.match(r.proposed, /^RUN cargo build --release$/m);
  assert.match(r.proposed, /^COPY --from=build \/app\/target\/release\/server \/usr\/local\/bin\/server$/m);
  assert.match(r.proposed, /^ENTRYPOINT \["\/usr\/local\/bin\/server", "--port", "8080"\]$/m);
  const ws = await fast(input(RUST_DF, 'rust', { 'Cargo.toml': '[workspace]\nmembers = ["a", "b"]\n' }), QUICK, offline);
  assert.doesNotMatch(ws.proposed, / AS build/);
  assert.equal(ws.changes.find(c => c.rule === 'not-split')?.applied, false);
});

test('rust: trixie and rust:1 tags ship on trixie-slim; rust:1 gets no toolchain suggestion', async () => {
  const t = await fast(input(RUST_DF.replace('rust:1.82', 'rust:1.91-trixie'), 'rust', CARGO), QUICK, offline);
  assert.match(t.proposed, /^FROM debian:trixie-slim$/m);
  assert.ok(t.changes.some(c => c.rule === 'rust-toolchain'));
  const one = await fast(input(RUST_DF.replace('rust:1.82', 'rust:1'), 'rust', CARGO), QUICK, offline);
  assert.match(one.proposed, /^FROM debian:trixie-slim$/m);
  assert.equal(one.changes.find(c => c.rule === 'rust-toolchain'), undefined);
  const bw = await fast(input(RUST_DF.replace('rust:1.82', 'rust:1.91-slim-bookworm'), 'rust', CARGO), QUICK, offline);
  assert.match(bw.proposed, /^FROM debian:bookworm-slim$/m);
  // Default suites checked by digest on Docker Hub (2026-12-07): 1.71 bullseye, 1.72 bookworm, 1.89 trixie.
  for (const [v, suite] of [['1.71', 'bullseye'], ['1.72', 'bookworm'], ['1.88', 'bookworm'], ['1.89', 'trixie']])
    assert.match((await fast(input(RUST_DF.replace('rust:1.82', `rust:${v}`), 'rust', CARGO), QUICK, offline)).proposed, new RegExp(`^FROM debian:${suite}-slim$`, 'm'), v);
});

test('rust: cargo run --bin picks that binary of several; -p, or several bins without --bin, is not split', async () => {
  const toml = { 'Cargo.toml': '[package]\nname = "app"\n\n[[bin]]\nname = "api"\npath = "src/api.rs"\n\n[[bin]]\nname = "worker"\npath = "src/worker.rs"\n' };
  const df = (run: string) => `FROM rust:1.82\nWORKDIR /app\nCOPY . .\nRUN cargo build --release\nCMD ${run}\n`;
  const w = await fast(input(df('["cargo", "run", "--release", "--bin", "worker", "--", "-v"]'), 'rust', toml), QUICK, offline);
  assert.match(w.proposed, /^COPY --from=build \/app\/target\/release\/worker \/usr\/local\/bin\/worker$/m);
  assert.match(w.proposed, /^ENTRYPOINT \["\/usr\/local\/bin\/worker", "-v"\]$/m);
  const direct = await fast(input(df('["/app/target/release/api"]'), 'rust', toml), QUICK, offline);
  assert.match(direct.proposed, /^ENTRYPOINT \["\/usr\/local\/bin\/api"\]$/m);
  for (const run of ['["cargo", "run", "--release"]', '["cargo", "run", "-p", "member"]', '["cargo", "run", "--example", "demo"]'])
    assert.doesNotMatch((await fast(input(df(run), 'rust', toml), QUICK, offline)).proposed, / AS build/, run);
});

test('rust: --locked only when a COPY brings Cargo.lock; a cache-mounted target/ is not split', async () => {
  const noLock = 'FROM rust:1.82\nWORKDIR /app\nCOPY Cargo.toml ./\nCOPY src ./src\nRUN cargo build --release\nCMD ["./target/release/hello"]\n';
  const r = await fast(input(noLock, 'rust', CARGO), QUICK, offline);
  assert.match(r.proposed, /^RUN cargo build --release$/m);
  assert.doesNotMatch(r.proposed, /--locked/);
  const cached = 'FROM rust:1.82\nWORKDIR /app\nCOPY . .\nRUN --mount=type=cache,target=/app/target cargo build --release\nCMD ["./target/release/hello"]\n';
  const c = await fast(input(cached, 'rust', CARGO), QUICK, offline);
  assert.doesNotMatch(c.proposed, / AS build/);
  assert.equal(c.changes.find(x => x.rule === 'not-split')?.applied, false);
});

const WORKER_DF = 'FROM mcr.microsoft.com/dotnet/sdk:8.0\nWORKDIR /src\nCOPY . .\nRUN dotnet publish -c Release -o /app/out\nENTRYPOINT ["dotnet", "/app/out/Worker.dll"]\n';
const WORKER = { 'Worker.csproj': '<Project Sdk="Microsoft.NET.Sdk.Worker"></Project>' };

test('dotnet-worker: split onto dotnet/runtime:{major}.0 with USER $APP_UID (8+), useradd and USER 10001 before 8', async () => {
  const r = await fast(input(WORKER_DF, 'dotnet-worker', WORKER), QUICK, offline);
  const [, build, runtime] = r.proposed.split(/^FROM /m);
  assert.match(build, /^mcr\.microsoft\.com\/dotnet\/sdk:8\.0 AS build\n/);
  assert.match(runtime, /^mcr\.microsoft\.com\/dotnet\/runtime:8\.0\n/);
  assert.match(runtime, /^WORKDIR \/app\nCOPY --from=build \/app\/out \/app$/m);
  assert.match(runtime, /^USER \$APP_UID\nENTRYPOINT \["dotnet", "Worker\.dll"\]\n$/m);
  assert.ok(r.changes.some(c => c.rule === 'non-root' && c.title === 'Run as $APP_UID' && c.applied));
  const old = await fast(input(WORKER_DF.replace('sdk:8.0', 'sdk:6.0').replace('-o /app/out', '-o out'), 'dotnet-worker', WORKER), QUICK, offline);
  assert.match(old.proposed, /^FROM mcr\.microsoft\.com\/dotnet\/runtime:6\.0$/m);
  assert.match(old.proposed, /^COPY --from=build \/src\/out \/app$/m);
  assert.match(old.proposed, /^USER 10001$/m);
  assert.ok(old.changes.some(c => c.rule === 'non-root' && c.title === 'Run as user 10001'));
  // The .NET runtime images are Debian: OS patches in both; useradd only where there is no $APP_UID.
  for (const p of [r.proposed, old.proposed]) assert.match(p.split(/^FROM /m).pop()!, /^RUN apt-get update && apt-get -y upgrade/m);
  assert.match(old.proposed.split(/^FROM /m).pop()!, /^RUN useradd -l --uid 10001/m);
  assert.doesNotMatch(runtime, /useradd/);
});

const NGINX_DF = 'FROM node:22 AS build\nWORKDIR /app\nCOPY . .\nRUN npm ci && npm run build\nFROM nginx:1.27.3-alpine\nCOPY --from=build /app/dist /usr/share/nginx/html\nEXPOSE 80\n';

test('static site: FROM nginx gets a not-applied nginx-unprivileged suggestion naming the port change; nginx keeps its own user', async () => {
  const r = await fast(input(NGINX_DF, 'node-web', NODE_PKG), QUICK, offline);
  const s = r.changes.find(c => c.rule === 'nginx-unprivileged')!;
  assert.equal(s.applied, false);
  assert.ok(s.reason.includes('FROM nginx/nginx-unprivileged:1-alpine'), s.reason);
  assert.ok(s.reason.includes('EXPOSE 8080'));
  assert.ok(s.reason.includes('the port changes from 80 to 8080'));
  assert.match(r.proposed, /^FROM nginx:1\.27\.3-alpine$/m);
  assert.doesNotMatch(r.proposed.split(/^FROM /m).pop()!, /^USER /m);
  const one = await fast(input('FROM nginx:1.27\nCOPY dist /usr/share/nginx/html\n', 'static-site'), QUICK, offline);
  assert.ok(one.changes.find(c => c.rule === 'nginx-unprivileged')!.reason.includes('FROM nginx/nginx-unprivileged:1\n'));
  assert.equal(one.changes.find(c => c.rule === 'not-split'), undefined, 'nothing to split: nginx is already the runtime');
  // nginx-unprivileged has no 1-bookworm tag: the suite suffix is dropped.
  const bw = await fast(input('FROM nginx:1.27-bookworm\nCOPY dist /usr/share/nginx/html\n', 'static-site'), QUICK, offline);
  assert.ok(bw.changes.find(c => c.rule === 'nginx-unprivileged')!.reason.includes('FROM nginx/nginx-unprivileged:1\n'));
});

test('static site: a copied custom nginx config gets the reason instead of the swap', async () => {
  const df = NGINX_DF.replace('EXPOSE 80', 'COPY nginx.conf /etc/nginx/conf.d/default.conf\nEXPOSE 80');
  const s = (await fast(input(df, 'node-web', NODE_PKG), QUICK, offline)).changes.filter(c => c.rule === 'nginx-unprivileged');
  assert.equal(s.length, 1);
  assert.equal(s[0].applied, false);
  assert.match(s[0].title, /custom nginx config/);
  assert.doesNotMatch(s[0].reason, /FROM nginx\/nginx-unprivileged/);
  assert.match(s[0].reason, /listen 80/);
});

test('Next.js: output standalone suggests the standalone copy lines, never applied; no suggestion without it', async () => {
  const files = { ...NODE_PKG, 'next.config.mjs': "export default { output: 'standalone' };\n" };
  const inp = input(NODE_DF, 'node-web', files);
  fs.mkdirSync(path.join(inp.root, 'public'));
  const s = (await fast(inp, QUICK, offline)).changes.find(c => c.rule === 'nextjs-standalone')!;
  assert.equal(s.applied, false);
  for (const l of ['COPY --from=build /app/.next/standalone ./', 'COPY --from=build /app/public ./public', 'COPY --from=build /app/.next/static ./.next/static', 'CMD ["node", "server.js"]'])
    assert.ok(s.reason.includes(l), l);
  const none = await fast(input(NODE_DF, 'node-web', { ...NODE_PKG, 'next.config.js': 'module.exports = {}\n' }), QUICK, offline);
  assert.equal(none.changes.find(c => c.rule === 'nextjs-standalone'), undefined);
});

test('Spring Boot: spring-boot in the pom suggests the layered-jar recipe, never applied', async () => {
  const df = 'FROM maven:3.9-eclipse-temurin-21\nWORKDIR /build\nCOPY . .\nRUN mvn -q package\nCMD ["java", "-jar", "target/app.jar"]\n';
  const pom = { 'pom.xml': '<project><parent><artifactId>spring-boot-starter-parent</artifactId></parent></project>' };
  const s = (await fast(input(df, 'java-service', pom), QUICK, offline)).changes.find(c => c.rule === 'spring-layers')!;
  assert.equal(s.applied, false);
  for (const l of ['RUN java -Djarmode=tools -jar /build/target/app.jar extract --layers --destination extracted', 'COPY --from=build /build/extracted/dependencies/ ./',
    'COPY --from=build /build/extracted/spring-boot-loader/ ./', 'COPY --from=build /build/extracted/snapshot-dependencies/ ./', 'COPY --from=build /build/extracted/application/ ./',
    'ENTRYPOINT ["java", "-jar", "app.jar"]'])
    assert.ok(s.reason.includes(l), l);
  const plain = await fast(input(df, 'java-service', { 'pom.xml': '<project/>' }), QUICK, offline);
  assert.equal(plain.changes.find(c => c.rule === 'spring-layers'), undefined);
});

// ---- remaining suggestions (never applied, never change the score) ----
const sug = async (df: string, profile: string | null, rule: string, files: Record<string, string> = {}) => {
  const r = await fast(input(df, profile, files), QUICK, offline);
  return { hits: r.changes.filter(c => c.rule === rule), r };
};

test('a secret ARG used in a RUN gets the exact secret-mount rewrite; unused or already mounted gets none', async () => {
  const df = 'FROM node:22\nWORKDIR /app\nARG NPM_TOKEN\nCOPY . .\nRUN echo "//r/:_authToken=$NPM_TOKEN" > .npmrc && npm ci\nCMD ["node", "server.js"]\n';
  const { hits, r } = await sug(df, 'node-web', 'secret-mount', NODE_PKG);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].applied, false);
  assert.match(hits[0].reason, /Used by 1 RUN line/);
  for (const t of ['RUN --mount=type=secret,id=npm_token,env=NPM_TOKEN', 'docker build --secret id=npm_token,env=NPM_TOKEN']) assert.ok(hits[0].reason.includes(t), t);
  assert.equal(score(r.changes), score(r.changes.filter(c => c.rule !== 'secret-mount')));
  assert.equal((await sug(df.replace('$NPM_TOKEN', 'x'), 'node-web', 'secret-mount', NODE_PKG)).hits.length, 0);
  assert.equal((await sug(df.replace('RUN echo', 'RUN --mount=type=secret,id=npm_token,env=NPM_TOKEN echo'), 'node-web', 'secret-mount', NODE_PKG)).hits.length, 0);
});

test('cache mounts per tool, only when the tool runs and no cache mount exists', async () => {
  const hits = async (run: string, pre = '') => (await sug(`FROM ubuntu:24.04 AS build\nWORKDIR /app\n${pre}RUN ${run}\nFROM ubuntu:24.04\nCOPY --from=build /app /app\n`, null, 'cache-mount')).hits;
  for (const [run, t] of [['npm ci', 'target=/root/.npm'], ['pip install -r r.txt', 'target=/root/.cache/pip'], ['go build ./...', 'target=/go/pkg/mod'], ['go build ./...', 'target=/root/.cache/go-build']]) {
    const h = await hits(run);
    assert.equal(h.length, 1, run);
    assert.equal(h[0].applied, false);
    assert.ok(h[0].reason.includes('--mount=type=cache,' + t), t);
  }
  assert.equal((await hits('--mount=type=cache,target=/root/.npm npm ci')).length, 0);
  assert.equal((await hits('echo hi')).length, 0);
  assert.equal((await hits('pip install --no-cache-dir -r r.txt')).length, 0, 'pip with --no-cache-dir');
  assert.equal((await hits('npm ci', 'USER 1000\n')).length, 0, 'non-root USER before the install');
  assert.equal((await sug('FROM ubuntu:24.04\nWORKDIR /app\nRUN npm ci\n', null, 'cache-mount')).hits.length, 0, 'single stage');
});

test('npm start that is not plain node x suggests node <script>; none when CMD is already node', async () => {
  const df = 'FROM node:22\nWORKDIR /app\nCOPY . .\nRUN npm install\nCMD ["npm", "start"]\n';
  const pkg = { 'package.json': '{"scripts":{"start":"node server.js --port 80 && echo"}}' };
  const { hits, r } = await sug(df, 'node-web', 'npm-signals', pkg);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].applied, false);
  assert.ok(hits[0].reason.includes('CMD ["node"'));
  assert.equal(score(r.changes), score(r.changes.filter(c => c.rule !== 'npm-signals')));
  assert.equal((await sug(df, 'node-web', 'npm-signals', NODE_PKG)).hits.length, 0);
});

test('shell-script start suggests --init or tini; none when tini is already used', async () => {
  const df = 'FROM ubuntu:24.04\nWORKDIR /app\nCOPY . .\nCMD ["./start.sh"]\n';
  const sh = { 'start.sh': '#!/bin/sh\nnode a.js &\nwait\n' };
  const { hits } = await sug(df, null, 'init-process', sh);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].applied, false);
  for (const t of ['docker run --init', 'ENTRYPOINT ["tini", "--"]']) assert.ok(hits[0].reason.includes(t), t);
  assert.equal((await sug(df.replace('CMD', 'ENTRYPOINT ["tini", "--"]\nCMD'), null, 'init-process', sh)).hits.length, 0);
  assert.equal((await sug(df, null, 'init-process', { 'start.sh': '#!/bin/sh\nsetup\nexec node a.js\n' })).hits.length, 0, 'script ends in exec');
  assert.equal((await sug(df, null, 'init-process')).hits.length, 0, 'unreadable script');
  assert.equal((await sug(df.replace('./start.sh', './docker-entrypoint.sh'), null, 'init-process', { 'docker-entrypoint.sh': sh['start.sh'] })).hits.length, 0, 'docker-entrypoint.sh');
  assert.equal((await sug(df.replace('./start.sh', 'node'), null, 'init-process')).hits.length, 0);
});

test('java start without a memory setting suggests MaxRAMPercentage=75; none when one is set', async () => {
  const df = 'FROM eclipse-temurin:21\nWORKDIR /app\nCOPY app.jar .\nCMD ["java", "-jar", "app.jar"]\n';
  const { hits } = await sug(df, null, 'jvm-memory');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].applied, false);
  assert.ok(hits[0].reason.includes('-XX:MaxRAMPercentage=75'));
  for (const x of [df.replace('"-jar"', '"-Xmx512m", "-jar"'), df.replace('CMD', 'ENV JAVA_TOOL_OPTIONS=-XX:MaxRAMPercentage=50\nCMD')])
    assert.equal((await sug(x, null, 'jvm-memory')).hits.length, 0);
});

test('labels suggested only for a project with .git and no LABEL; silent otherwise', async () => {
  const df = 'FROM ubuntu:24.04\nWORKDIR /app\nCMD ["x"]\n';
  const git = (d: string) => { const i = input(d, null); fs.mkdirSync(path.join(i.root, '.git')); return fast(i, QUICK, offline); };
  const hits = (await git(df)).changes.filter(c => c.rule === 'oci-labels');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].applied, false);
  for (const t of ['org.opencontainers.image.source', 'org.opencontainers.image.revision']) assert.ok(hits[0].reason.includes(t), t);
  assert.equal((await git(df + 'LABEL a=b\n')).changes.filter(c => c.rule === 'oci-labels').length, 0, 'has a LABEL');
  assert.equal((await sug(df, null, 'oci-labels')).hits.length, 0, 'no .git');
});

test('dockerignore is looked up next to the Dockerfile', async () => {
  // A .dockerignore at the top must not count for a Dockerfile in a subfolder.
  const top = input(NODE_DF, 'node-web', { ...NODE_PKG, '.dockerignore': 'x\n' });
  fs.mkdirSync(path.join(top.root, 'sub'));
  const miss = await fast({ ...top, root: path.join(top.root, 'sub') }, { preferDistroless: false, quick: true }, offline);
  assert.ok(miss.changes.some(c => c.rule === 'dockerignore'));
  fs.writeFileSync(path.join(top.root, 'sub', '.dockerignore'), 'node_modules\n');
  const r = await fast({ ...top, root: path.join(top.root, 'sub') }, { preferDistroless: false, quick: true }, offline);
  assert.ok(!r.changes.some(c => c.rule === 'dockerignore'));
  const own = input(NODE_DF, 'node-web', { ...NODE_PKG, 'Dockerfile.dev.dockerignore': 'x\n' });
  const r2 = await fast({ ...own, dockerfileName: 'Dockerfile.dev' }, { preferDistroless: false, quick: true }, offline);
  assert.ok(!r2.changes.some(c => c.rule === 'dockerignore'));
});

test('no second header on a CHA-written file', async () => {
  const deep = '# Recommended by CHA Deep harden: built, run next to the original and scanned. Still review before use.\n# Build stage: your original steps (not shipped).\n' + NODE_DF;
  for (const settings of [{ preferDistroless: false, quick: true }, { preferDistroless: true, inPlace: true }]) {
    const r = await fast(input(deep, 'node-web', NODE_PKG), settings, offline);
    const heads = r.proposed.split('\n').filter(l => /^# (Recommended|Suggested) by CHA/.test(l));
    assert.deepEqual(heads, [HEADER]);
  }
});

test('nginx pin keeps major.minor', async () => {
  const r = await fast(input('FROM nginx:1.27\nCOPY site /usr/share/nginx/html\n', 'static-site'), { preferDistroless: false, quick: true }, offline);
  assert.match(r.proposed, /^FROM nginx:1\.27$/m);
});

test('build-arg FROM is not pinned', async () => {
  const r = await fast(input('ARG V=3.12\nFROM python:${V}-slim\nCMD ["python"]\n', 'python-web'), { preferDistroless: false, quick: true }, resolve);
  assert.match(r.proposed, /^ARG V=3\.12$/m);
  assert.match(r.proposed, /^FROM python:\$\{V\}-slim$/m);
  assert.ok(r.changes.some(c => c.rule === 'pin-base' && !c.applied));
});

test('next standalone suggestion skips missing public', async () => {
  const files = { 'next.config.js': "module.exports = { output: 'standalone' }", 'package.json': '{}' };
  const r = await fast(input(NODE_DF, 'node-web', files), { preferDistroless: false, quick: true }, offline);
  const s = r.changes.find(c => c.rule === 'nextjs-standalone')!;
  assert.doesNotMatch(s.reason, /\/app\/public/);
  const withPublic = input(NODE_DF, 'node-web', files);
  fs.mkdirSync(path.join(withPublic.root, 'public'));
  const r2 = await fast(withPublic, { preferDistroless: false, quick: true }, offline);
  assert.match(r2.changes.find(c => c.rule === 'nextjs-standalone')!.reason, /\/app\/public/);
});

// ---- users, setuid, volumes ----
test('setuid strip after the last install', async () => {
  const r = await fast(input('FROM ubuntu:24.04\nRUN apt-get install -y python3 sudo\nCMD ["python3"]\n', null), QUICK, offline);
  const lines = r.proposed.split('\n');
  const strip = lines.findIndex(l => /find \/ -xdev -perm \/6000/.test(l));
  const installs = lines.flatMap((l, n) => /^RUN .*apt-get install/.test(l) ? [n] : []);
  assert.ok(strip > 0 && installs.length && installs.every(n => n < strip), r.proposed);
  assert.doesNotMatch(lines[installs[0]], /\bsudo\b/);
});

test('volume folders chowned to the new user', async () => {
  const r = await fast(input('FROM ubuntu:24.04\nVOLUME /app/data\nCMD ["sleep", "1"]\n', null), QUICK, offline);
  const lines = r.proposed.split('\n');
  const run = lines.indexOf("RUN mkdir -p '/app/data' && chown 10001:10001 '/app/data'");
  const user = lines.findIndex(l => /^USER /.test(l));
  assert.ok(run > 0 && run < user, r.proposed);
});

test('unknown base gets no user', async () => {
  const r = await fast(input('FROM mcr.microsoft.com/azurelinux/base/core:3.0\nCMD ["sleep", "1"]\n', null), QUICK, offline);
  assert.doesNotMatch(r.proposed, /^USER /m);
  const c = r.changes.find(c => c.rule === 'non-root')!;
  assert.equal(c.applied, false);
});

test('in-place named user where useradd exists', async () => {
  const u = await fast(input('FROM ubuntu:24.04\nCMD ["sleep", "1"]\n', null), QUICK, offline);
  assert.match(u.proposed, /useradd -l --uid 10001/);
  assert.match(u.proposed, /^USER 10001$/m);
  const ubi = await fast(input('FROM registry.access.redhat.com/ubi9/ubi:9.5\nCMD ["sleep", "1"]\n', null), QUICK, offline);
  assert.match(ubi.proposed, /useradd -l --uid 10001/);
  assert.match(ubi.proposed, /^USER 10001$/m);
  const w = await fast(input('FROM cgr.dev/chainguard/wolfi-base:latest\nCMD ["sleep", "1"]\n', null), QUICK, offline);
  assert.match(w.proposed, /adduser (-\w+ )*-D (-\w+ )*-u 10001/);
  assert.match(w.proposed, /^USER 10001$/m);
});

test('ubi old minor suggests newest and merges upgrade', async () => {
  const r = await fast(input('FROM registry.access.redhat.com/ubi9/ubi:9.5\nRUN dnf install -y python3\n', null), QUICK, offline);
  const s = r.changes.find(c => c.rule === 'base-minor')!;
  assert.equal(s.applied, false);
  assert.match(s.title, /registry\.access\.redhat\.com\/ubi9\/ubi:latest/);
  assert.match(s.reason, /newest 9\.x/);
  assert.match(s.reason, /by digest/);
  const min = await fast(input('FROM registry.access.redhat.com/ubi9/ubi-minimal:9.5\nCMD ["x"]\n', null), QUICK, offline);
  assert.match(min.changes.find(c => c.rule === 'base-minor')!.title, /ubi9\/ubi-minimal:latest/);
  assert.match(r.proposed, /^RUN dnf -y upgrade && dnf install -y python3/m);
  assert.equal(r.proposed.match(/dnf -y upgrade/g)!.length, 1);
});

test('root costs 20 even when only suggested: nginx proposal accepted', async () => {
  const files = { ...NODE_PKG, '.dockerignore': 'node_modules\n' };
  const first = await fast(input(NGINX_DF, 'node-web', files), QUICK, resolve);
  const again = await fast(input(first.proposed, 'node-web', files), QUICK, resolve);
  assert.ok(score(again.changes) <= 80, JSON.stringify(again.changes));
});
