'use strict';

const { readMessages, writeMessage } = require('./protocol.cjs');
const { TOOLS, callTool } = require('./tools.cjs');

const PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'cha-mcp-server', version: '0.3.0' };
// Sent to the AI client at connect time, so CHA's knowledge is used whenever a Dockerfile is written or edited.
const INSTRUCTIONS = [
  'CHA (Container Hardening Advisor) holds hardening knowledge for container images.',
  'Whenever you create or edit a Dockerfile or container image: first call cha_guidance (project folder or stack) and follow it;',
  'then call cha_quick_harden (Quick harden, seconds, no Docker) with dockerfileText set to your draft, and apply the changes that fit: each is rule-based and untested, so check it suits the base image and the app.',
  'For evidence (built, run side by side with the original, scanned), call cha_deep_harden (Deep harden: it also scans and explains the image) on the saved Dockerfile (about 2 to 12 minutes (measured: 2 min warm, 2 to 9 min cold for Node, Python, Go and Java, up to 11 min when a base image is pulled; ML images 10 to 25 min)).',
  'Never remove what the guidance says to keep; for ML/GPU images only patch and harden.',
].join(' ');

/** Tool calls still running, by request id, so a notifications/cancelled can stop them. */
const running = new Map();

async function handleRequest(message, api, notify = () => {}) {
  if (!message || typeof message !== 'object' || typeof message.method !== 'string') {
    return null;
  }

  if (message.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id: message.id,
      result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS }
    };
  }

  if (message.method === 'tools/list') {
    return { jsonrpc: '2.0', id: message.id, result: { tools: TOOLS } };
  }

  if (message.method === 'tools/call') {
    const params = message.params || {};
    // Long runs (Deep harden) report each step when the client asked for progress.
    const token = params._meta && params._meta.progressToken;
    let step = 0;
    const progress = token === undefined ? undefined
      : (msg, at) => {
        step = at ? at.step : step + 1;
        notify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: step, ...(at && at.total ? { total: at.total } : {}), message: msg } });
      };
    const ac = new AbortController();
    running.set(message.id, ac);
    let result;
    try { result = await callTool(api, params.name, params.arguments || {}, progress, ac.signal); } finally { running.delete(message.id); }
    if (ac.signal.aborted) return null;   // the client cancelled: it expects no answer
    return {
      jsonrpc: '2.0',
      id: message.id,
      result: { content: [{ type: 'text', text: result.text ?? JSON.stringify(result) }], isError: result.result === 'REJECTED' }
    };
  }

  if (message.method === 'notifications/cancelled') {
    const ac = running.get((message.params || {}).requestId);
    if (ac) ac.abort();
    return null;
  }

  if (message.id === undefined) {
    return null;
  }

  return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } };
}

function startServer(input, output, api) {
  readMessages(input, async (message) => {
    const response = await handleRequest(message, api, (n) => writeMessage(output, n));
    if (response) {
      writeMessage(output, response);
    }
  });
}

module.exports = { handleRequest, startServer, PROTOCOL_VERSION, SERVER_INFO };
