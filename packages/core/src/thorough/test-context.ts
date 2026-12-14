import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readContext, validateContext } from './context';

function dirWith(json: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cha-ctx-'));
  fs.mkdirSync(path.join(dir, '.cha'));
  fs.writeFileSync(path.join(dir, '.cha', 'context.json'), typeof json === 'string' ? json : JSON.stringify(json));
  return dir;
}

test('no context file means no owner context', () => {
  assert.deepEqual(readContext(fs.mkdtempSync(path.join(os.tmpdir(), 'cha-ctx-'))), {});
});

test('a valid context file is read', () => {
  const c = { needsShell: true, check: { method: 'POST', path: '/api/echo', body: '{"a":1}', contentType: 'application/json', expectStatus: 201, expectText: 'ok' } };
  assert.deepEqual(readContext(dirWith(c)), c);
});

test('an invalid field is refused with its name', () => {
  assert.throws(() => readContext(dirWith({ needsShell: 'yes' })), /needsShell/);
  assert.throws(() => readContext(dirWith({ check: { method: 'DELETE', path: '/', expectStatus: 200 } })), /check\.method/);
  assert.throws(() => readContext(dirWith({ check: { method: 'GET', path: 'nope', expectStatus: 200 } })), /check\.path/);
  assert.throws(() => readContext(dirWith({ check: { method: 'GET', path: '/', expectStatus: '200' } })), /check\.expectStatus/);
  assert.throws(() => readContext(dirWith({ check: { method: 'GET', path: '/', expectStatus: 200, contentType: 'a\r\nX-Evil: 1' } })), /check\.contentType/);
  assert.throws(() => readContext(dirWith({ needShell: true })), /needShell/);
  assert.throws(() => readContext(dirWith({ check: { method: 'POST', path: '/', body: 'a\u0000b', expectStatus: 200 } })), /check\.body/);
  assert.throws(() => readContext(dirWith({ check: { method: 'GET', path: '/', expectStatus: 200, expectText: 'a\u0000' } })), /check\.expectText/);
  // BusyBox wget prints no body for an error status, so the text could never be found.
  assert.throws(() => readContext(dirWith({ check: { method: 'GET', path: '/', expectStatus: 404, expectText: 'gone' } })), /check\.expectText.*300/);
  assert.throws(() => readContext(dirWith('{not json')), /context\.json/);
});

test('validateContext checks an object given directly (MCP, CLI)', () => {
  assert.deepEqual(validateContext({ mustRunAsRoot: true }), { mustRunAsRoot: true });
  assert.throws(() => validateContext([]), /object/);
});
