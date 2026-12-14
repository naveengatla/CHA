import test from 'node:test';
import assert from 'node:assert/strict';
import { runtimeSnippet } from './runtime';
import { renderReport } from '../report/markdown';
import type { ThoroughResult } from '../thorough';

test('runtimeSnippet: numeric USER and a high port', () => {
  const s = runtimeSnippet('FROM node:22\nUSER 10001\nEXPOSE 3000\n');
  assert.match(s, /runAsUser: 10001/);
  assert.match(s, /containerPort: 3000/);
  assert.match(s, /readOnlyRootFilesystem: true/);
  assert.match(s, /Starting point, not tested/);
  assert.doesNotMatch(s, /NET_BIND_SERVICE/);
});

test('runtimeSnippet: a port below 1024 adds NET_BIND_SERVICE with a comment', () => {
  assert.match(runtimeSnippet('FROM nginx\nUSER 101\nEXPOSE 80/tcp\n'), /add: \[NET_BIND_SERVICE\]   # EXPOSE below 1024/);
});

test('runtimeSnippet: writable folders become emptyDir and tmpfs; tested header', () => {
  const s = runtimeSnippet('FROM x\nUSER 10001\n', { writable: ['/app/logs'], tested: true });
  assert.match(s, /mountPath: \/app\/logs/);
  assert.match(s, /emptyDir/);
  assert.match(s, /tmpfs: \[\/tmp, \/app\/logs\]/);
  assert.match(s, /Measured by Deep harden/);
});

test('runtimeSnippet: a named user asks for the numeric UID; distroless nonroot is 65532; last USER of the last stage wins', () => {
  assert.match(runtimeSnippet('FROM python:3.12\nUSER app\n'), /use the numeric UID of app/);
  assert.match(runtimeSnippet('FROM gcr.io/distroless/static:nonroot\nUSER nonroot\n'), /runAsUser: 65532/);
  assert.match(runtimeSnippet('FROM a\nUSER 1\nFROM b\nUSER 5\nUSER 7\r\n'), /runAsUser: 7\b/);
});

test('USER node is UID 1000 and .NET $APP_UID is 1654', () => {
  assert.match(runtimeSnippet('FROM node:22-slim\nUSER node\n'), /runAsUser: 1000\b/);
  assert.match(runtimeSnippet('FROM mcr.microsoft.com/dotnet/aspnet:8.0\nUSER $APP_UID\n'), /runAsUser: 1654\b/);
});

const deepResult = (extra: object) => {
  const w = { name: 'w', proposed: 'FROM x\nUSER 10001\nEXPOSE 8080\n', changes: [], image: 'i', sizeBytes: 1, accepted: true };
  return { understand: { image: { user: 'root', ports: [], ref: 'x' }, packages: [], warnings: [], findings: { app: [], os: [] } }, original: { behaviour: {}, sizeBytes: 1, findings: [] },
    candidates: [w], winner: w, notes: [], message: 'ok', observedSeconds: 20, lockedDown: true, appDir: '/app', ...extra } as unknown as ThoroughResult;
};

test('Deep report: observed writes give the measured header and a mount per folder', () => {
  const md = renderReport(deepResult({ writable: ['/app/logs'] }));
  assert.match(md, /## Run it with these settings/);
  assert.match(md, /Measured by Deep harden: folders under \/app/);
  assert.match(md, /mountPath: \/app\/logs/);
  assert.match(md, /starts empty/);
});

test('Deep report: writes not observed give the untested header', () => {
  const md = renderReport(deepResult({}));
  assert.match(md, /Starting point, not tested/);
  assert.doesNotMatch(md, /Measured by Deep harden/);
});

test('Deep report: an app writing into its own folder gets a writable root and no mount over the app', () => {
  const md = renderReport(deepResult({ writesAppFolder: true }));
  assert.match(md, /readOnlyRootFilesystem: false/);
  assert.match(md, /move its writes to a separate folder/);
  assert.doesNotMatch(md, /mountPath: \/app\b/);
  assert.doesNotMatch(md, /read_only: true/);
  assert.match(md, /Measured by Deep harden/);
});

test('quick runtime block not read-only when chowned', () => {
  const s = runtimeSnippet('FROM node:22-slim\nCOPY --from=build --chown=node:node /app /app\nVOLUME /app/data\nUSER node\n', { writesAppFolder: true, volumes: ['/app/data'] });
  assert.match(s, /readOnlyRootFilesystem: false/);
  assert.match(s, /mountPath: \/app\/data/);
  assert.match(s, /^    volumes:\n      - \/app\/data/m);
});

test('measured line names written folders or none, never the build stage folder', () => {
  const none = runtimeSnippet('FROM x\nUSER 10001\n', { writable: [], tested: true, appDir: '/src' });
  assert.match(none, /the app wrote no folders/);
  assert.doesNotMatch(none, /\/src/);
  const md = renderReport(deepResult({ writable: [], appDir: '/src' }));
  assert.match(md, /the app wrote no folders/);
  assert.doesNotMatch(md, /\/src/);
});
