'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { handleRequest, PROTOCOL_VERSION, SERVER_INFO } = require('./server.cjs');

test('initialize returns the protocol version, tool capability and server info', async () => {
  const response = await handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, {});
  assert.equal(response.jsonrpc, '2.0');
  assert.equal(response.id, 1);
  assert.equal(response.result.protocolVersion, PROTOCOL_VERSION);
  assert.deepEqual(response.result.capabilities, { tools: {} });
  assert.deepEqual(response.result.serverInfo, SERVER_INFO);
  assert.match(response.result.instructions, /cha_guidance[\s\S]*cha_quick_harden[\s\S]*cha_deep_harden/);
});

test('a notification (no id) produces no response', async () => {
  const response = await handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }, {});
  assert.equal(response, null);
});

test('tools/list returns the tool list as an array (guidance, quick, deep, lookup)', async () => {
  const response = await handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, {});
  assert.ok(Array.isArray(response.result.tools));
  assert.equal(response.result.tools.length, 4);
});

test('tools/call on an unknown tool is an id-matched error result naming UNKNOWN_TOOL', async () => {
  const response = await handleRequest({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'bogus_tool', arguments: {} } }, {});
  assert.equal(response.id, 4);
  assert.equal(response.result.isError, true);
  assert.ok(response.result.content[0].text.includes('UNKNOWN_TOOL'));
});

test('an unknown method returns a JSON-RPC method-not-found error', async () => {
  const response = await handleRequest({ jsonrpc: '2.0', id: 5, method: 'bogus/method' }, {});
  assert.equal(response.id, 5);
  assert.equal(response.error.code, -32601);
});

test('tools/call with a progressToken forwards each step as a notifications/progress message', async () => {
  const sent = [];
  const api = { thorough: async (o) => { o.progress('Building your image'); o.progress('Scanning'); return {}; }, summarizeThorough: () => 'ok', hideSecrets: t => t };
  const r = await handleRequest({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'cha_deep_harden', arguments: { folder: '/p' }, _meta: { progressToken: 'tok' } } }, api, n => sent.push(n));
  assert.equal(r.result.content[0].text, 'ok');
  assert.deepEqual(sent.map(n => [n.method, n.params.progressToken, n.params.progress, n.params.message]),
    [['notifications/progress', 'tok', 1, 'Building your image'], ['notifications/progress', 'tok', 2, 'Scanning']]);
});

test('a step and total from Deep harden are sent as progress and total', async () => {
  const sent = [];
  const api = { thorough: async (o) => { o.progress('Running the original', { step: 3 }); o.progress('Writing the report', { step: 7, total: 7 }); return { winner: null }; }, summarizeThorough: () => 'ok', hideSecrets: t => t };
  await handleRequest({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'cha_deep_harden', arguments: { folder: '/p' }, _meta: { progressToken: 't' } } }, api, n => sent.push(n));
  assert.deepEqual(sent.map(n => [n.params.progress, n.params.total]), [[3, undefined], [7, 7]]);
});

test('notifications/cancelled stops the running tool call and no answer is sent for it', async () => {
  let seen;
  const api = { thorough: (o) => new Promise((_, reject) => { seen = o.signal; o.signal.addEventListener('abort', () => reject(new Error('Cancelled.'))); }), summarizeThorough: () => 'ok', hideSecrets: t => t };
  const call = handleRequest({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'cha_deep_harden', arguments: { folder: '/p' } } }, api, () => {});
  await new Promise(r => setImmediate(r));
  assert.equal(await handleRequest({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 11 } }, api, () => {}), null);
  assert.equal(seen.aborted, true);
  assert.equal(await call, null);
});
