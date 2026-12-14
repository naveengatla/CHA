'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { readMessages, writeMessage } = require('./protocol.cjs');

test('parses newline-delimited JSON and ignores blank lines', () => {
  const input = new PassThrough();
  const received = [];
  readMessages(input, (msg) => received.push(msg));
  input.write('{"a":1}\n\n{"b":2}\n');
  assert.deepEqual(received, [{ a: 1 }, { b: 2 }]);
});

test('buffers a message split across multiple chunks', () => {
  const input = new PassThrough();
  const received = [];
  readMessages(input, (msg) => received.push(msg));
  input.write('{"a"');
  input.write(':1}\n');
  assert.deepEqual(received, [{ a: 1 }]);
});

test('skips an unparseable line without throwing and keeps processing later lines', () => {
  const input = new PassThrough();
  const received = [];
  readMessages(input, (msg) => received.push(msg));
  input.write('not json\n{"ok":true}\n');
  assert.deepEqual(received, [{ ok: true }]);
});

test('writeMessage writes exactly one JSON line', () => {
  const output = new PassThrough();
  let written = '';
  output.on('data', (chunk) => { written += chunk.toString('utf8'); });
  writeMessage(output, { hello: 'world' });
  assert.equal(written, '{"hello":"world"}\n');
});
