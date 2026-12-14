import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeUnderstand } from './text';
import type { UnderstandResult } from '../understand';

let n = 0;
const f = (severity: any, layer: 'os' | 'app', fixedIn: string[] = []) => ({ id: `X${n++}`, severity, pkg: 'p', version: '1', type: layer === 'os' ? 'deb' : 'npm', fixedIn, layer });

const u = {
  root: '/p', finalBase: 'node:22',
  image: { ref: 'cha-original:1', id: 'sha256:x', os: 'linux', arch: 'amd64', sizeBytes: 412 * 1024 * 1024, layers: 9, user: 'root', ports: [3000], entrypoint: [], cmd: [], envNames: [], healthcheck: false },
  packages: [{ name: 'a', version: '1', type: 'deb' }, { name: 'b', version: '1', type: 'npm' }],
  findings: { os: [f('critical', 'os', ['2']), f('high', 'os')], app: [f('medium', 'app')] },
  risk: 17, profile: { id: 'node', title: 'Node.js web', stance: 'standard' }, kind: 'service', warnings: ['The container runs as root.'],
} as unknown as UnderstandResult;

test('summary states base, workload, size, user and ports in plain words', () => {
  const s = summarizeUnderstand(u);
  assert.match(s, /Base image: node:22/);
  assert.match(s, /Workload: Node\.js web/);
  assert.match(s, /432 MB/);
  assert.match(s, /service listening on port 3000/);
  assert.match(s, /Runs as: root/);
});

test('summary separates image vulnerabilities from app-dependency ones and says CHA does not change the latter', () => {
  const s = summarizeUnderstand(u);
  assert.match(s, /Image vulnerabilities: 1 critical, 1 high \(1 fixable\)/);
  assert.match(s, /App dependency vulnerabilities: 1 medium \(0 fixable\) — reported only; CHA does not change your dependencies/);
});

test('summary says when no profile matched', () => {
  assert.match(summarizeUnderstand({ ...u, profile: null }), /Workload: not recognised — CHA will only patch and harden/);
});

test('counts are unique vulnerabilities; package matches are said separately', () => {
  const { countBySeverity } = require('./text');
  const dup = [f('critical', 'os'), f('critical', 'os'), f('high', 'os')].map((x, i) => ({ ...x, id: i < 2 ? 'CVE-1' : 'CVE-2', pkg: `p${i}` }));
  assert.equal(countBySeverity(dup), '1 critical, 1 high (3 package matches, 0 fixable)');
});

test('sizes are decimal MB, like docker image ls', () => {
  assert.match(summarizeUnderstand({ ...u, image: { ...u.image, sizeBytes: 1_584_318_403 } }), /1584 MB/);
});
