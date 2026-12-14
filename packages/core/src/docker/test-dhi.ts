import test from 'node:test';
import assert from 'node:assert/strict';
import { dhiReachable } from './dhi';
import type { Runner } from './run';

const fake = (code: number, stderr = '', notFound = false): Runner => async () => ({ code, stdout: '', stderr, timedOut: false, truncated: false, notFound });

test('dhiReachable: ok when the inspect succeeds', async () => assert.equal(await dhiReachable(fake(0)), 'ok'));
test('dhiReachable: login when the registry refuses', async () => {
  assert.equal(await dhiReachable(fake(1, 'failed to authorize: unauthorized')), 'login');
  assert.equal(await dhiReachable(fake(1, 'Authentication required')), 'login');
  assert.equal(await dhiReachable(fake(1, 'pull access denied')), 'login');
});
test('dhiReachable: offline for any other failure', async () => {
  assert.equal(await dhiReachable(fake(1, 'dial tcp: no such host')), 'offline');
  assert.equal(await dhiReachable(fake(-1, '', true)), 'offline');
});
test('Docker not running is offline, not login, even when the text says denied', async () => {
  assert.equal(await dhiReachable(fake(1, 'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock')), 'offline');
  assert.equal(await dhiReachable(fake(1, 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?')), 'offline');
  assert.equal(await dhiReachable(fake(1, 'error during connect: open //./pipe/docker_engine: access is denied')), 'offline');
});
