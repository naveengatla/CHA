'use strict';

const path = require('path');
const { spawn } = require('child_process');

const SERVER_PATH = path.join(__dirname, 'bin', 'cha-mcp-server.cjs');

function rpc(id, method, params) {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
}

function main() {
  const child = spawn('node', [SERVER_PATH], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buffer = '';
  const responses = [];
  let passed = 0;
  let failed = 0;

  function check(name, condition) {
    if (condition) {
      passed++;
      console.log('PASS: ' + name);
    } else {
      failed++;
      console.log('FAIL: ' + name);
    }
  }

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.trim().length === 0) continue;
      responses.push(JSON.parse(line));
    }
    if (responses.length === 3) {
      finish();
    }
  });

  function finish() {
    const [initResp, listResp, callResp] = responses;
    check('initialize responds with a protocolVersion', typeof initResp.result.protocolVersion === 'string');
    check('tools/list returns a tool array', Array.isArray(listResp.result.tools));
    check('tools/call on an unknown tool returns an error result', callResp.result.isError === true && callResp.result.content[0].text.includes('UNKNOWN_TOOL'));

    child.stdin.end();
    console.log(JSON.stringify({ passed, failed }));
    process.exitCode = failed ? 1 : 0;
  }

  child.stdin.write(rpc(1, 'initialize', {}));
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  child.stdin.write(rpc(2, 'tools/list', {}));
  child.stdin.write(rpc(3, 'tools/call', { name: 'bogus_tool', arguments: {} }));
}

main();
