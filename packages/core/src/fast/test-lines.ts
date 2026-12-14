import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fast, FastInput, Change } from './index';
import { LOCK_CASES, withoutLockCopy } from './lock-cases';
import { lineFixes, applyLineFixes, resolveLineFixes } from './lines';
import { parseDockerfile } from '../understand/dockerfile';
import { loadProfiles } from '../knowledge/profiles';

const profiles = loadProfiles();
const DIGEST = 'sha256:' + 'd'.repeat(64);

function input(dockerfileText: string, profileId: string | null = null, files: Record<string, string> = {}, root?: string): FastInput {
  root ??= fs.mkdtempSync(path.join(os.tmpdir(), 'cha-lines-'));
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(root, f), c);
  return { root, dockerfileText, dockerfile: parseDockerfile(dockerfileText), profile: profileId ? profiles.find(p => p.id === profileId)! : null, user: 'root' };
}
/** Line fixes without digest pins (those need a registry lookup). */
const fixes = (df: string) => lineFixes(input(df)).filter(c => !c.fix!.lookup);
const fixed = (df: string) => applyLineFixes(df, fixes(df));
const only = (df: string, rule: string) => fixes(df).filter(c => c.rule === rule);

test('sudo package stays while the shipped stage still calls sudo', () => {
  assert.match(fixed('FROM ubuntu:24.04\nRUN apt-get install -y sudo curl && sudo -u nobody true\nCMD ["x"]\n'), /install -y --no-install-recommends sudo curl/);
  // A sudo prefix that is stripped does not keep it: one pass reaches the fixed point.
  const once = fixed('FROM ubuntu:24.04\nRUN apt-get install -y sudo curl\nRUN sudo make install\nCMD ["x"]\n');
  assert.doesNotMatch(once, /\bsudo\b/);
  assert.deepEqual(fixes(once), []);
});

test('apk add gets --no-cache and a separate apk update is dropped; already --no-cache is left alone', () => {
  assert.equal(fixed('FROM alpine:3.20\nRUN apk update && apk add curl\n'), 'FROM alpine:3.20\nRUN apk add --no-cache curl\n');
  assert.equal(fixes('FROM alpine:3.20\nRUN apk add --no-cache curl\n').length, 0);
});

test('apk update before apk upgrade is kept (the upgrade needs a fresh index)', () => {
  assert.equal(fixed('FROM alpine:3.20\nRUN apk update && apk upgrade && apk add x\n'), 'FROM alpine:3.20\nRUN apk update && apk upgrade && apk add --no-cache x\n');
});

test('G30/G31 + cache cleanup: apt install becomes apt-get install, merged into one fix', () => {
  const df = 'FROM debian:12\nRUN apt install -y git\n';
  assert.equal(fixed(df), 'FROM debian:12\nRUN apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*\n');
  const f = fixes(df);
  assert.equal(f.length, 1);
  assert.match(f[0].title, /; /);
  assert.equal(f[0].applied, true);
  assert.deepEqual({ line: f[0].fix!.line, endLine: f[0].fix!.endLine }, { line: 1, endLine: 1 });
  assert.equal(fixes('FROM debian:12\nRUN apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*\n').length, 0);
});

test('-y is added to dnf/yum/microdnf/zypper installs that lack it; present -y is kept', () => {
  assert.match(fixed('FROM fedora:40\nRUN dnf install python3 && dnf clean all\n'), /RUN dnf install -y python3 && dnf clean all\n/);
  assert.match(fixed('FROM x\nRUN zypper install curl && zypper clean -a\n'), /RUN zypper install -y curl && zypper clean -a\n/);
  assert.equal(fixes('FROM fedora:40\nRUN dnf install -y python3 && dnf clean all\n').length, 0);
  assert.equal(fixes('FROM debian:12\nRUN apt-get -qq install --no-install-recommends x && rm -rf /var/lib/apt/lists/*\n').length, 0);
});

test('dnf/yum/microdnf installs end with <pm> clean all; zypper with zypper clean -a', () => {
  assert.equal(fixed('FROM x\nRUN yum install -y httpd\n'), 'FROM x\nRUN yum install -y httpd && yum clean all\n');
  assert.equal(fixed('FROM x\nRUN microdnf install -y tar\n'), 'FROM x\nRUN microdnf install -y tar && microdnf clean all\n');
  assert.equal(fixed('FROM x\nRUN zypper -n install curl\n'), 'FROM x\nRUN zypper -n install curl && zypper clean -a\n');
  assert.equal(fixes('FROM x\nRUN yum install -y httpd && yum clean all\n').length, 0);
});

test('all but the last CMD/ENTRYPOINT/HEALTHCHECK of a stage are deleted (fix text "")', () => {
  const df = 'FROM x\nCMD ["a"]\nENTRYPOINT ["e"]\nCMD ["b"]\n';
  const f = only(df, 'duplicate-start');
  assert.equal(f.length, 1);
  assert.deepEqual(f[0].fix, { line: 1, endLine: 1, text: '' });
  assert.equal(fixed(df), 'FROM x\nENTRYPOINT ["e"]\nCMD ["b"]\n');
  assert.equal(only('FROM x AS a\nCMD ["a"]\nFROM x\nCMD ["b"]\n', 'duplicate-start').length, 0);
});

test('MAINTAINER becomes the OCI authors label', () => {
  assert.equal(fixed('FROM x\nMAINTAINER Jane <jane@example.com>\n'), 'FROM x\nLABEL org.opencontainers.image.authors="Jane <jane@example.com>"\n');
  assert.equal(only('FROM x\nLABEL org.opencontainers.image.authors="Jane"\n', 'maintainer-label').length, 0);
});

test('local ADD becomes COPY; archives, URLs, git and --checksum stay ADD', () => {
  assert.equal(fixed('FROM x\nADD src/ /app/\n'), 'FROM x\nCOPY src/ /app/\n');
  assert.equal(fixed('FROM x\nADD --chown=1:1 a b /app/\n'), 'FROM x\nCOPY --chown=1:1 a b /app/\n');
  for (const a of ['app.tar.gz /opt/', 'app.tgz /opt/', 'app.zip /opt/', 'https://x.io/a /a', 'git@github.com:o/r.git /r', 'https://github.com/o/r.git /r', '--checksum=sha256:abc https://x.io/a /a'])
    assert.equal(only(`FROM x\nADD ${a}\n`, 'add-to-copy').length, 0, a);
});

test('a leading sudo is dropped while the stage still runs as root; never after a non-root USER', () => {
  assert.equal(fixed('FROM debian:12\nRUN sudo make install\n'), 'FROM debian:12\nRUN make install\n');
  assert.equal(fixes('FROM debian:12\nUSER app\nRUN sudo apt-get update\n').length, 0);
});

test('sudo stays on bases not known to start as root (Kubeflow jovyan, unknown bases)', () => {
  assert.equal(only('FROM kubeflownotebookswg/jupyter-pytorch:v1.9.2\nRUN sudo make install\n', 'no-sudo').length, 0);
  assert.equal(only('FROM x\nRUN sudo make install\n', 'no-sudo').length, 0);
});

test('G49 and the pin are separate Changes; applying only python-env leaves the FROM as written', () => {
  const df = 'FROM python:3.12\nCMD ["python","a.py"]\n';
  const all = lineFixes(input(df));
  assert.deepEqual(all.map(c => c.rule).sort(), ['pin-base', 'python-env']);
  assert.equal(all.find(c => c.rule === 'pin-base')!.fix!.lookup, 'python:3.12');
  const env = all.filter(c => c.rule === 'python-env');
  assert.deepEqual(env[0].fix, { line: 1, endLine: 0, text: 'ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1' });
  assert.equal(applyLineFixes(df, env), 'FROM python:3.12\nENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1\nCMD ["python","a.py"]\n');
});

test('the apt lists cleanup is not added to a RUN when a later RUN installs without its own apt-get update', async () => {
  const df = 'FROM debian:12\nRUN apt-get update && apt-get install -y curl\nRUN apt-get install -y git\nCMD ["x"]\n';
  const out = fixed(df).split('\n');
  assert.doesNotMatch(out[1], /rm -rf \/var\/lib\/apt\/lists/);
  assert.match(out[1], /--no-install-recommends curl$/);
  assert.match(out[2], /git && rm -rf \/var\/lib\/apt\/lists\/\*$/);
  const r = await fast(input(df), { preferDistroless: false, quick: true }, async () => null);
  assert.doesNotMatch(r.proposed.split('\n').find(l => /curl/.test(l))!, /rm -rf/);
  // A later RUN with its own update does not need the earlier lists.
  assert.match(fixed(df.replace('RUN apt-get install -y git', 'RUN apt-get update && apt-get install -y git')).split('\n')[1], /rm -rf \/var\/lib\/apt\/lists/);
});

test('an untagged or latest FROM gets no digest pin line fix (Quick asks to choose a version)', () => {
  for (const b of ['node', 'node:latest', 'ghcr.io/x/y']) assert.equal(lineFixes(input(`FROM ${b}\nCMD ["x"]\n`)).filter(c => c.rule === 'pin-base').length, 0, b);
});

test('pins: a FROM using a build arg is never pinned', () => {
  assert.equal(lineFixes(input('ARG V=3.12\nFROM python:${V}\nCMD ["x"]\n')).filter(c => c.rule === 'pin-base').length, 0);
});

test('the final python stage gets PYTHONDONTWRITEBYTECODE and PYTHONUNBUFFERED after its FROM', () => {
  assert.equal(fixed('FROM python:3.12\nCMD ["python","a.py"]\n'), 'FROM python:3.12\nENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1\nCMD ["python","a.py"]\n');
  assert.equal(only('FROM python:3.12\nENV PYTHONUNBUFFERED=1\nCMD ["python","a.py"]\n', 'python-env').length, 0);
  assert.equal(only('FROM python:3.12 AS build\nRUN true\nFROM debian:12\nCMD ["x"]\n', 'python-env').length, 0);
});

test('go build gets -trimpath', () => {
  assert.equal(fixed('FROM golang:1.23\nRUN go build -o /out/s .\n'), 'FROM golang:1.23\nRUN go build -trimpath -o /out/s .\n');
  assert.equal(only('FROM golang:1.23\nRUN go build -trimpath -o /out/s .\n', 'go-trimpath').length, 0);
});

test('useradd gets -l (no huge lastlog file for big UIDs)', () => {
  assert.equal(fixed('FROM debian:12\nRUN useradd -u 10001 app\n'), 'FROM debian:12\nRUN useradd -l -u 10001 app\n');
  assert.equal(only('FROM debian:12\nRUN useradd --no-log-init -u 10001 app\n', 'useradd-no-log-init').length, 0);
});

test('pins: an unpinned FROM gets a lookup fix; scratch, stage refs and digests do not', async () => {
  const df = 'FROM node:22 AS build\nRUN true\nFROM build\nFROM scratch\nFROM node:22@' + DIGEST + '\n';
  const pins = lineFixes(input(df)).filter(c => c.rule === 'pin-base');
  assert.equal(pins.length, 1);
  assert.deepEqual(pins[0].fix, { line: 0, endLine: 0, text: 'FROM node:22@{digest} AS build', lookup: 'node:22' });
  assert.equal(applyLineFixes(df, pins), df, 'unresolved pins are skipped');
  const done = await resolveLineFixes(pins, async () => DIGEST);
  assert.equal(done[0].fix!.text, `FROM node:22@${DIGEST} AS build`);
  assert.equal(done[0].fix!.lookup, undefined);
  assert.equal((await resolveLineFixes(pins, async () => null)).length, 0);
});

test('CRLF and a \\ continuation: the fix spans both physical lines and keeps the continuation', () => {
  const df = 'FROM debian:12\r\nRUN apt-get install -y \\\r\n  curl\r\nCMD ["x"]\r\n';
  const f = fixes(df);
  assert.equal(f.length, 1);
  assert.equal(f[0].fix!.line, 1);
  assert.equal(f[0].fix!.endLine, 2);
  assert.equal(fixed(df), 'FROM debian:12\r\nRUN apt-get install -y --no-install-recommends \\\r\n  curl && rm -rf /var/lib/apt/lists/*\r\nCMD ["x"]\r\n');
});

test('quoted text is never rewritten', () => {
  assert.equal(fixes('FROM debian:12\nRUN echo "apt install x"\n').length, 0);
  assert.equal(fixes('FROM debian:12\nRUN sh -c \'apk add curl\'\n').length, 0);
  assert.equal(fixed('FROM debian:12\nRUN echo "apt install x" && apt install -y y\n'),
    'FROM debian:12\nRUN echo "apt install x" && apt-get install -y --no-install-recommends y && rm -rf /var/lib/apt/lists/*\n');
});

test('apt update becomes apt-get update', () => {
  assert.match(fixed('FROM debian:12\nRUN apt update && apt install -y curl\n'),/apt-get update && apt-get install/);
});

test('mixed package managers in one RUN: each command gets its own rewrite', () => {
  assert.equal(fixed('FROM x\nRUN dnf install -y a && apk add b\n'), 'FROM x\nRUN dnf install -y a && apk add --no-cache b && dnf clean all\n');
});

// ---- invariant: fixes are idempotent and fast() is the same on the fixed text ----
// Every Dockerfile used in test-fast.ts (with its profile and project files), plus samples/*/Dockerfile. Later tasks append here.
const NODE_PKG = { 'package.json': '{"scripts":{"start":"node server.js"}}' };
const LOCK = { ...NODE_PKG, 'package-lock.json': '{}' };
const NODE_DF = 'FROM node:22\nWORKDIR /app\nCOPY package.json ./\nRUN npm install\nCOPY . .\nEXPOSE 3000\nCMD ["npm", "start"]\n';
export const FIXTURES: { df: string; profile: string | null; files?: Record<string, string>; root?: string }[] = [
  { df: 'FROM debian:12\nRUN apt update && apt install -y curl\n', profile: null },
  { df: NODE_DF, profile: 'node-web', files: NODE_PKG },
  { df: NODE_DF, profile: 'node-web', files: LOCK },
  { df: NODE_DF.replace('COPY package.json ./', 'COPY package*.json ./'), profile: 'node-web', files: LOCK },
  { df: NODE_DF.replace('node:22', 'node:20'), profile: 'node-web', files: NODE_PKG },
  { df: NODE_DF.replace('EXPOSE 3000\n', 'EXPOSE 3000\nHEALTHCHECK CMD wget -qO- http://localhost:3000/healthz\n'), profile: 'node-web', files: NODE_PKG },
  { df: 'FROM python:3.12.4\nWORKDIR /srv\nRUN apt-get update && apt-get install -y gcc libpq-dev curl\nCOPY requirements.txt .\nRUN pip install -r requirements.txt\nCOPY . .\nCMD ["gunicorn", "app:app"]\n', profile: 'python-web', files: { 'requirements.txt': 'flask\npsycopg2' } },
  { df: 'FROM golang:1.23.2\nWORKDIR /src\nCOPY . .\nRUN go build -o /out/server ./cmd/server\nEXPOSE 8080\nENTRYPOINT ["/out/server"]\n', profile: 'go-static', files: { 'go.mod': 'module x\ngo 1.23' } },
  { df: 'FROM maven:3.9-eclipse-temurin-21\nWORKDIR /build\nCOPY . .\nRUN mvn -q package\nCMD ["java", "-jar", "target/app.jar"]\n', profile: 'java-service', files: { 'pom.xml': '<project/>' } },
  { df: 'FROM pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime\nRUN pip install transformers\nCMD python serve.py\n', profile: 'ml-gpu' },
  { df: 'FROM node:22 AS deps\nRUN npm ci\nFROM deps AS build\nRUN npm run build\nFROM node:22-slim\nCOPY --from=build /app /app\nCMD ["node","/app/server.js"]\n', profile: 'node-web', files: NODE_PKG },
  { df: 'FROM ruby:3.3\nCMD ["ruby","app.rb"]\n', profile: null },
  { df: 'FROM node:22\nWORKDIR /app\nCOPY . .\nENTRYPOINT ["node","server.js"]\n', profile: 'node-web', files: NODE_PKG },
  { df: 'FROM python:3.12\nWORKDIR /app\nCOPY . .\nCMD gunicorn -b 0.0.0.0:$PORT app:app\n', profile: 'python-web' },
  { df: 'FROM golang:1.23\nCOPY . .\nRUN go build -o server .\nCMD ["./server"]\n', profile: 'go-static' },
  { df: 'FROM python:3.12-alpine\nWORKDIR /app\nRUN apk add --no-cache gcc\nCOPY . .\nCMD ["python","app.py"]\n', profile: 'python-web' },
  { df: `FROM node:20.11.1@sha256:${'a'.repeat(64)}\nCMD ["node","x.js"]\n`, profile: null },
  { df: 'FROM eclipse-temurin:17.0.9_9-jre\nCMD ["java","-version"]\n', profile: null },
  { df: 'FROM registry.access.redhat.com/ubi9/ubi:9.4\nCMD ["x"]\n', profile: null },
  { df: 'FROM amazoncorretto:21\nCMD ["java","-version"]\n', profile: null },
  { df: 'FROM debian:12\nCMD ["x"]\n', profile: null },
  { df: 'FROM eclipse-temurin:21-jre\nCOPY target/app.jar /app.jar\nCOPY dist ./dist\nCMD ["java","-jar","/app.jar"]\n', profile: null },
  { df: 'FROM kubeflownotebookswg/jupyter-pytorch:v1.9.2\nUSER root\nRUN apt-get update && apt-get install -y curl\nWORKDIR /app\nCOPY train.py .\nCMD ["python", "/app/train.py"]\n', profile: 'ml-gpu' },
  { df: 'FROM ubuntu:24.04\nUSER root\nCMD ["sleep", "1"]\n', profile: null },
  { df: 'FROM debian:12\nRUN apt-get update && apt-get install -y curl\nRUN apt-get install -y git\nCMD ["x"]\n', profile: null },
  { df: 'FROM node\nWORKDIR /app\nCOPY . .\nCMD ["node", "server.js"]\n', profile: 'node-web', files: NODE_PKG },
  { df: 'FROM python:3.12\nWORKDIR /app\nCOPY pyproject.toml poetry.lock ./\nRUN poetry install\nCOPY . .\nRUN poetry run pytest\nCMD ["python", "app.py"]\n', profile: null, files: { 'pyproject.toml': '', 'poetry.lock': '' } },
  { df: 'FROM golang:1.23\nWORKDIR /src\nCOPY . .\nRUN go build -o /usr/local/bin/inventory .\nEXPOSE 8080\nCMD ["inventory"]\n', profile: 'go-static' },
  { df: 'FROM golang:1.23\nWORKDIR /src\nCOPY . .\nRUN go install .\nCMD ["inventory"]\n', profile: 'go-static' },
  { df: 'FROM golang:1.23\nWORKDIR /src\nCOPY . .\nRUN make\nCMD ["inventory"]\n', profile: 'go-static' },
  ...['mcr.microsoft.com/dotnet/aspnet:8.0-noble-chiseled', 'cgr.dev/chainguard/python:latest', 'dhi.io/node:22'].map(b => ({ df: `FROM ${b}\nCOPY app /app\nCMD ["/app/x"]\n`, profile: null })),
  { df: 'FROM mcr.microsoft.com/dotnet/aspnet:8.0-noble-chiseled\nCOPY app /app\nENTRYPOINT ["dotnet","/app/x.dll"]\n', profile: null },
  { df: 'FROM mcr.microsoft.com/dotnet/aspnet:8.0\nCOPY app /app\nENTRYPOINT ["dotnet","/app/x.dll"]\n', profile: null },
  { df: 'FROM python:3.12\nENV AWS_SECRET_ACCESS_KEY=abc123 DB_PASSWORD=hunter2 APP_MODE=prod\nARG GITHUB_TOKEN\nADD https://example.com/tool.tar.gz /opt/\nWORKDIR /app\nCOPY . .\nRUN pip install -r requirements.txt\nCMD gunicorn -b 0.0.0.0:8000 app:app\n', profile: 'python-web' },
  { df: `FROM node:22@${DIGEST}\nWORKDIR /app\nCOPY . .\nRUN npm ci --omit=dev\nUSER node\nCMD ["node", "server.js"]\n`, profile: 'node-web', files: NODE_PKG },
  { df: 'FROM python:3.11 AS build\nRUN pip install x\nFROM python:3.11\nCOPY --from=build /a /a\nUSER 1000\nCMD ["python","a.py"]\n', profile: 'python-web' },
  { df: 'FROM maven:3.9.9-eclipse-temurin-21\nCMD ["java","-version"]\n', profile: null },
  { df: 'FROM pytorch/pytorch:2.5.1-cuda12.4-cudnn9-devel\nCMD ["python","a.py"]\n', profile: 'ml-gpu' },
  { df: 'FROM kubeflownotebookswg/jupyter-pytorch:v1.9.0\nCOPY train.py /home/jovyan/\nCMD ["python", "train.py"]\n', profile: 'ml-gpu' },
  { df: 'FROM mcr.microsoft.com/dotnet/sdk:8.0 AS build\nWORKDIR /src\nCOPY . .\nRUN dotnet publish -c Release -o /app\nFROM mcr.microsoft.com/dotnet/aspnet:8.0\nWORKDIR /app\nCOPY --from=build /app .\nENV ASPNETCORE_URLS=http://+:80\nEXPOSE 80\nENTRYPOINT ["dotnet", "Api.dll"]\n', profile: 'dotnet-web' },
  { df: 'FROM python:3.11\nWORKDIR /app\nCOPY requirements.txt .\nRUN pip install -r requirements.txt\nCOPY . .\nEXPOSE 8000\nCMD ["uvicorn", "app:app", "--host", "0.0.0.0"]\n', profile: 'ml-gpu', files: { 'requirements.txt': 'torch==2.5.1\nfastapi' } },
  { df: 'FROM kubeflownotebookswg/jupyter-pytorch:v1.9.0\nUSER root\nRUN apt-get update && apt-get -y upgrade && rm -rf /var/lib/apt/lists/*\nUSER jovyan\nCOPY train.py /home/jovyan/\nCMD ["python", "train.py"]\n', profile: 'ml-gpu' },
  { df: `FROM node:22@sha256:${'1'.repeat(64)}\nCMD ["node","a.js"]\n`, profile: 'node-web' },
  { df: 'FROM gcr.io/distroless/static-debian13:nonroot\nCOPY app /app\nCMD ["/app"]\n', profile: null },
  { df: 'FROM amazonlinux:2023\nRUN dnf install -y python3\nCMD ["python3","app.py"]\n', profile: null },
  ...['registry.access.redhat.com/ubi9/python-311', 'cgr.dev/chainguard/node:latest-dev'].map(b => ({ df: `FROM ${b}\nCMD ["app"]\n`, profile: null })),
  { df: 'FROM node:22\nUSER node\nEXPOSE 80\nCMD ["node", "a.js"]\n', profile: null },
  { df: 'FROM node:22\nCOPY --chown=node:node . /app\nUSER node\nCMD ["node", "/app/a.js"]\n', profile: null },
  { df: 'FROM node:22\nWORKDIR /app\nCOPY app.js ./\nRUN npm install\nCMD ["node", "app.js"]\n', profile: null, files: LOCK },
  { df: 'FROM node:22\nCOPY . .\nCMD ["node", "server.js"]\n', profile: 'node-web', files: NODE_PKG },
  { df: 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nCMD ["node", "server.js"]\n', profile: 'node-web', files: NODE_PKG },
  { df: 'FROM debian:13\nWORKDIR /app\nCOPY . .\nCMD ["./run"]\n', profile: null },
  { df: 'FROM node:22\nWORKDIR /app\nCOPY . .\nRUN npm install\nENTRYPOINT ["./entrypoint.sh"]\nCMD ["serve"]\n', profile: 'node-web', files: NODE_PKG },
  { df: 'FROM python:3.12-alpine\nWORKDIR /app\nRUN apk update && apk add gcc libpq\nCOPY . .\nENTRYPOINT ["sh", "start.sh"]\n', profile: 'python-web' },
  { df: 'FROM python:3.12\nWORKDIR /app\nLABEL org.opencontainers.image.title=web\nCOPY . .\nRUN pip install -r requirements.txt\nEXPOSE 8000\nSTOPSIGNAL SIGINT\nVOLUME /data\nHEALTHCHECK --interval=30s CMD curl -f http://localhost:8000/healthz || exit 1\nCMD ["gunicorn","app:app"]\n', profile: 'python-web', files: { 'requirements.txt': 'flask\n' } },
  { df: 'FROM golang:1.23\nWORKDIR /src\nCOPY . .\nRUN go build -o /out/server .\nHEALTHCHECK CMD curl -f http://localhost:8080/healthz\nCMD ["/out/server"]\n', profile: 'go-static' },
  ...LOCK_CASES.flatMap(c => { const files = { [c.manifest]: '{}', [c.lock]: '', ...c.extra }; return [{ df: c.df, profile: null, files }, { df: withoutLockCopy(c), profile: null, files }]; }),
  { df: 'FROM node:22\nWORKDIR /app\nCOPY package.json pnpm-lock.yaml ./\nRUN pnpm install\nCOPY . .\nCMD ["node", "server.js"]\n', profile: 'node-web', files: { ...NODE_PKG, 'pnpm-lock.yaml': '' } },
  { df: 'FROM node:22\nWORKDIR /app\nCOPY package.json ./\nRUN yarn install\nRUN yarn install --silent\nCOPY . .\nCMD ["node", "server.js"]\n', profile: null, files: { 'package.json': '{}', 'yarn.lock': '' } },
  { df: 'FROM node:22\nWORKDIR /app\nCOPY package.json yarn.lock ./\nRUN yarn install\nCOPY . .\nCMD ["node", "server.js"]\n', profile: 'node-web', files: { ...NODE_PKG, 'yarn.lock': '' } },
  { df: 'FROM python:3.12\nWORKDIR /app\nCOPY pyproject.toml uv.lock ./\nRUN uv sync\nRUN pytest\nCMD ["python", "app.py"]\n', profile: null, files: { 'pyproject.toml': '', 'uv.lock': '' } },
  // Rust, .NET worker, static site, Next.js, Spring Boot.
  { df: 'FROM rust:1.82\nWORKDIR /app\nCOPY . .\nRUN cargo build --release\nEXPOSE 8080\nCMD ["./target/release/hello"]\n', profile: 'rust', files: { 'Cargo.toml': '[package]\nname = "hello"\n', 'Cargo.lock': '' } },
  { df: 'FROM rust:1.82\nWORKDIR /app\nCOPY . .\nCMD ["cargo", "run", "--release", "--", "--port", "8080"]\n', profile: 'rust', files: { 'Cargo.toml': '[package]\nname = "svc"\n[[bin]]\nname = "server"\n' } },
  { df: 'FROM rust:1.82\nWORKDIR /app\nCOPY . .\nRUN cargo build --release\nCMD ["cargo", "run", "--release", "--bin", "worker"]\n', profile: 'rust', files: { 'Cargo.toml': '[package]\nname = "app"\n[[bin]]\nname = "api"\n[[bin]]\nname = "worker"\n' } },
  { df: 'FROM rust:1.91-trixie\nWORKDIR /app\nCOPY Cargo.toml ./\nCOPY src ./src\nRUN cargo build --release\nCMD ["./target/release/hello"]\n', profile: 'rust', files: { 'Cargo.toml': '[package]\nname = "hello"\n', 'Cargo.lock': '' } },
  { df: 'FROM rust:1.82\nWORKDIR /app\nCOPY . .\nRUN --mount=type=cache,target=/app/target cargo build --release\nCMD ["./target/release/hello"]\n', profile: 'rust', files: { 'Cargo.toml': '[package]\nname = "hello"\n' } },
  { df: 'FROM mcr.microsoft.com/dotnet/sdk:8.0\nWORKDIR /src\nCOPY . .\nRUN dotnet publish -c Release -o /app/out\nENTRYPOINT ["dotnet", "/app/out/Worker.dll"]\n', profile: 'dotnet-worker' },
  { df: 'FROM mcr.microsoft.com/dotnet/sdk:6.0\nWORKDIR /src\nCOPY . .\nRUN dotnet publish -c Release -o out\nENTRYPOINT ["dotnet", "/src/out/Worker.dll"]\n', profile: 'dotnet-worker' },
  { df: 'FROM node:22 AS build\nWORKDIR /app\nCOPY . .\nRUN npm ci && npm run build\nFROM nginx:1.27.3-alpine\nCOPY --from=build /app/dist /usr/share/nginx/html\nEXPOSE 80\n', profile: 'node-web', files: NODE_PKG },
  { df: 'FROM node:22 AS build\nWORKDIR /app\nCOPY . .\nRUN npm ci && npm run build\nFROM nginx:1.27\nCOPY nginx.conf /etc/nginx/nginx.conf\nCOPY --from=build /app/dist /usr/share/nginx/html\n', profile: 'node-web', files: NODE_PKG },
  { df: 'FROM nginx:1.27\nCOPY dist /usr/share/nginx/html\n', profile: 'static-site' },
  { df: NODE_DF, profile: 'node-web', files: { ...NODE_PKG, 'next.config.js': "module.exports = { output: 'standalone' }\n" } },
  { df: 'FROM maven:3.9-eclipse-temurin-21\nWORKDIR /build\nCOPY . .\nRUN mvn -q package\nCMD ["java", "-jar", "target/app.jar"]\n', profile: 'java-service', files: { 'pom.xml': '<artifactId>spring-boot-starter-parent</artifactId>' } },
  { df: 'FROM node:22\nWORKDIR /app\nARG NPM_TOKEN\nCOPY . .\nRUN echo "//r/:_authToken=$NPM_TOKEN" > .npmrc && npm ci\nCMD ["node", "server.js"]\n', profile: 'node-web', files: NODE_PKG },
  { df: 'FROM node:22\nWORKDIR /app\nCOPY . .\nRUN npm install\nCMD ["npm", "start"]\n', profile: 'node-web', files: { 'package.json': '{"scripts":{"start":"node server.js --port 80 && echo"}}' } },
  { df: 'FROM ubuntu:24.04\nWORKDIR /app\nRUN pip install x && go build ./...\nCOPY . .\nCMD ["./start.sh"]\n', profile: null },
  { df: 'FROM eclipse-temurin:21\nWORKDIR /app\nCOPY app.jar .\nCMD ["java", "-jar", "app.jar"]\n', profile: null },
  // sudo package: a later sudo prefix that gets stripped, and a sudo call that stays (the package must stay too).
  { df: 'FROM ubuntu:24.04\nRUN apt-get install -y sudo curl\nRUN sudo make install\nCMD ["x"]\n', profile: null },
  { df: 'FROM ubuntu:24.04\nRUN apt-get install -y sudo curl && sudo -u nobody true\nCMD ["x"]\n', profile: null },
  // Line-fix cases: each rule fires at least once.
  { df: 'FROM alpine:3.20\nMAINTAINER Jane\nRUN apk update && apk add curl\nADD src/ /app/\nRUN sudo useradd -u 10001 app\nCMD ["a"]\nCMD ["b"]\n', profile: null },
  { df: 'FROM debian:12\r\nRUN apt install \\\r\n  curl\r\nRUN yum install x\r\nRUN zypper in y\r\nCMD ["x"]\r\n', profile: null },
  { df: 'ARG V=3.12\nFROM python:${V}\nRUN apk update && apk upgrade && apk add x\nCMD ["x"]\n', profile: null },
  { df: 'FROM kubeflownotebookswg/jupyter-pytorch:v1.9.2\nRUN sudo apt-get update\nCMD ["python", "a.py"]\n', profile: 'ml-gpu' },
  ...['go-static', 'node-web', 'python-web'].map(id => {
    const root = path.resolve(__dirname, '../../../../samples', id);
    return { df: fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8'), profile: id, root };
  }),
];

test('invariant: line fixes are idempotent and fast() gives the same proposal on the fixed text (offline)', async () => {
  const offline = async () => null;
  for (const [n, f] of FIXTURES.entries()) {
    const x = f.df, inp = input(x, f.profile, f.files, f.root);
    const noPins = applyLineFixes(x, lineFixes(inp));
    assert.deepEqual(lineFixes(input(noPins)).filter((c: Change) => !c.fix!.lookup).map(c => c.title), [], `fixture ${n}: idempotent`);
    const pinned = applyLineFixes(x, await resolveLineFixes(lineFixes(inp), async () => DIGEST));
    assert.deepEqual(lineFixes(input(pinned)).map(c => c.title), [], `fixture ${n}: idempotent with pins`);
    for (const s of [{ preferDistroless: false, quick: true }, { preferDistroless: true }]) {
      const a = await fast(inp, s, offline), b = await fast(input(noPins, f.profile, f.files, f.root), s, offline);
      assert.equal(a.proposed, b.proposed, `fixture ${n}`);
    }
  }
});

test('fast(): line-fix changes come first and carry their fix; the proposal includes them', async () => {
  const r = await fast(input('FROM debian:12\nMAINTAINER Jane\nRUN apt install -y git\nCMD ["x"]\n'), { preferDistroless: false, quick: true }, async () => null);
  assert.ok(r.changes[0].fix && r.changes[1].fix);
  assert.ok(!r.changes.slice(2).some(c => c.fix));
  assert.match(r.proposed, /LABEL org\.opencontainers\.image\.authors="Jane"/);
  assert.match(r.proposed, /RUN apt-get install -y --no-install-recommends git && rm -rf/);
});
