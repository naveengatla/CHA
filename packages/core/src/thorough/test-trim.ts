import test from 'node:test';
import assert from 'node:assert/strict';
import { trimPlan, simulatePurge, trimmedDockerfile, trimSkipReason } from './trim';
import { RunResult } from '../docker/run';
import type { Profile } from '../knowledge/profiles';

const profile = { removablePackages: [
  { name: 'curl', reason: 'fetch tool', when: 'no-healthcheck-uses' },
  { name: 'wget', reason: 'fetch tool' },
  { name: 'git', reason: 'vcs' },
  { name: 'zsh', reason: 'shell', when: 'owner-no-shell' },
  { name: 'not-installed', reason: 'x' },
] } as unknown as Profile;
const present = ['curl', 'wget', 'git', 'zsh', 'libc6', 'tzdata', 'ca-certificates', 'vim-tiny'].map(name => ({ name, version: '1', type: 'deb', files: [`/usr/bin/${name}`] }));

test('trimPlan removes only listed packages that are installed and were not seen in use', () => {
  const p = trimPlan(profile, new Set(['git', 'libc6']), present, {}, false);
  assert.deepEqual(p.remove, ['curl', 'wget']);
  assert.deepEqual(p.keep.map(k => k.name), ['git', 'zsh']);
  assert.match(p.keep[0].why, /in use/);
  assert.match(p.keep[1].why, /no shell/);
  assert.deepEqual(p.couldRemove, ['vim-tiny']);
});

test('"could remove" never lists essential, Priority-required or lib* packages', () => {
  const names = ['bash', 'sed', 'grep', 'tar', 'gzip', 'findutils', 'mawk', 'debconf', 'base-passwd', 'hostname', 'init-system-helpers', 'ncurses-base',
    'ncurses-bin', 'sysvinit-utils', 'bsdutils', 'diffutils', 'libc-bin', 'gpgv', 'debian-archive-keyring', 'tzdata', 'libssl3', 'libzstd1', 'procps', 'ca-certificates', 'vim-tiny'];
  const p = trimPlan(profile, new Set(), names.map(name => ({ name, version: '1', type: 'deb', files: [`/x/${name}`] })), {}, false);
  assert.deepEqual(p.couldRemove, ['vim-tiny']);
});

test('trimPlan: owner says no shell lets "owner-no-shell" packages go; a HEALTHCHECK keeps curl', () => {
  const p = trimPlan(profile, new Set(), present, { needsShell: false }, true);
  assert.deepEqual(p.remove, ['wget', 'git', 'zsh']);
  assert.deepEqual(p.keep, [{ name: 'curl', why: 'a HEALTHCHECK may use it' }]);
});

test('fix: a listed package with no known files is kept: its use could not be checked', () => {
  const p = trimPlan(profile, new Set(), [...present.filter(x => x.name !== 'wget'), { name: 'wget', version: '1', type: 'deb' }], {}, false);
  assert.ok(!p.remove.includes('wget'));
  assert.deepEqual(p.keep.find(k => k.name === 'wget'), { name: 'wget', why: 'its files are not known, so use could not be checked' });
});

test('fix: a package named in the HEALTHCHECK text is kept, listed condition or not', () => {
  const p = trimPlan(profile, new Set(), present, {}, 'HEALTHCHECK CMD curl -f localhost:3000 || wget -q -O- localhost:3000');
  assert.ok(!p.remove.includes('curl') && !p.remove.includes('wget'));
  assert.deepEqual(p.keep.find(k => k.name === 'wget'), { name: 'wget', why: 'the HEALTHCHECK uses it' });
  // A word inside another word does not count.
  assert.ok(trimPlan(profile, new Set(), present, {}, 'HEALTHCHECK CMD node healthcurl.js').keep.every(k => k.name !== 'wget'));
});

test('fix: the real node-web, python-web and java-service profiles keep curl when a HEALTHCHECK exists', () => {
  const { loadProfiles } = require('../knowledge/profiles');
  for (const id of ['node-web', 'python-web', 'java-service']) {
    const prof = loadProfiles().find((x: Profile) => x.id === id);
    const p = trimPlan(prof, new Set(), present, {}, 'HEALTHCHECK CMD node check.js');
    assert.ok(!p.remove.includes('curl') && !p.remove.includes('wget'), id);
  }
});

test('fix: essential packages are never removed, even when listed', () => {
  const ess = { removablePackages: [{ name: 'bash', reason: 'x' }, { name: 'perl-base', reason: 'x' }, { name: 'wget', reason: 'x' }] } as unknown as Profile;
  const pk = ['bash', 'perl-base', 'wget'].map(name => ({ name, version: '1', type: 'deb', files: [`/usr/bin/${name}`] }));
  const p = trimPlan(ess, new Set(), pk, { needsShell: false }, false);
  assert.deepEqual(p.remove, ['wget']);
  assert.deepEqual(p.keep, [{ name: 'bash', why: 'essential package' }, { name: 'perl-base', why: 'essential package' }]);
});

test('fix: trimmedDockerfile refuses a name that is not a Debian package name', () => {
  assert.throws(() => trimmedDockerfile('FROM debian:12-slim\n', ['curl; rm -rf /']), /package name/);
});

test('fix: an earlier non-root USER in the stage: the purge runs as root, then switches back', () => {
  // Only one USER: the purge goes before it and runs as the base's user, no switching.
  const df = 'FROM node:22-slim\nUSER node\nCOPY . /app\nCMD ["node","s.js"]\n';
  assert.equal(trimmedDockerfile(df, ['curl']), 'FROM node:22-slim\nRUN apt-get purge -y curl && rm -rf /var/lib/apt/lists/*\nUSER node\nCOPY . /app\nCMD ["node","s.js"]\n');
  // A non-root USER before the last one: wrapped, and the final USER still follows.
  const df2 = 'FROM node:22-slim\nUSER node\nCOPY . /app\nUSER node\nCMD ["x"]\n';
  assert.equal(trimmedDockerfile(df2, ['curl']), 'FROM node:22-slim\nUSER node\nCOPY . /app\nUSER root\nRUN apt-get purge -y curl && rm -rf /var/lib/apt/lists/*\nUSER node\nUSER node\nCMD ["x"]\n');
});

const ok = (stdout = '', code = 0): RunResult => ({ code, stdout, stderr: '', timedOut: false, truncated: false, notFound: false });

test('simulatePurge: a package whose purge would remove others is not removed, only reported', async () => {
  const calls: string[][] = [];
  const runner = async (_c: string, args: string[]) => {
    calls.push(args);
    const name = args[args.length - 1];
    if (name === 'curl') return ok('NOTE: This is only a simulation!\nPurg curl [7.88.1-10]\n');
    if (name === 'git') return ok('Purg git-man [1:2.39]\nPurg git [1:2.39]\nRemv liberror-perl:amd64 [0.17]\n');
    return ok('', 100);
  };
  const r = await simulatePurge('slim-img', ['curl', 'git', 'wget'], runner);
  assert.deepEqual(r.safe, ['curl']);
  assert.deepEqual(r.pullsOthers, [{ name: 'git', also: ['git-man', 'liberror-perl'] }, { name: 'wget', also: ['(simulation failed)'] }]);
  const a = calls[0];
  assert.ok(a.includes('--network=none') && a.includes('--rm') && a.includes('slim-img'));
  assert.deepEqual(a.slice(a.indexOf('slim-img') + 1), ['-s', 'purge', 'curl']);
  assert.equal(a[a.indexOf('--entrypoint') + 1], 'apt-get');
});

test('trimmedDockerfile purges in the runtime stage, before USER', () => {
  const df = 'FROM node:22 AS build\nRUN npm ci\nFROM node:22-slim\nCOPY --from=build /app /app\n# CHA: run as an ordinary user, not root.\nUSER node\nCMD ["node","server.js"]\n';
  assert.equal(trimmedDockerfile(df, ['curl', 'wget']),
    'FROM node:22 AS build\nRUN npm ci\nFROM node:22-slim\nCOPY --from=build /app /app\nRUN apt-get purge -y curl wget && rm -rf /var/lib/apt/lists/*\n# CHA: run as an ordinary user, not root.\nUSER node\nCMD ["node","server.js"]\n');
  assert.equal(trimmedDockerfile('FROM debian:12-slim\nCMD ["x"]\n', ['curl']), 'FROM debian:12-slim\nCMD ["x"]\nRUN apt-get purge -y curl && rm -rf /var/lib/apt/lists/*\n');
});

test('Alpine or any non-Debian runtime: trimming is skipped with the reason', () => {
  assert.match(trimSkipReason({ id: 'alpine', version: '3.20' })!, /alpine.*Debian\/Ubuntu/);
  assert.match(trimSkipReason(undefined)!, /not known/);
  assert.equal(trimSkipReason({ id: 'debian', version: '12' }), null);
  assert.equal(trimSkipReason({ id: 'ubuntu', version: '24.04' }), null);
});

test('"could remove" never lists essential, required, TLS or profile-kept packages', () => {
  const deb = (name: string) => ({ name, version: '1', type: 'deb', files: ['/usr/bin/' + name] });
  const present = ['ca-certificates', 'openssl', 'mount', 'login.defs', 'gnu-coreutils', 'p11-kit', 'procps', 'locales', 'my-tool', 'nodejs-doc'].map(deb);
  const plan = trimPlan({ removablePackages: [], alwaysKeep: ['nodejs-doc (the runtime docs, kept for this test)'] }, new Set(), present as never, {}, false);
  assert.deepEqual(plan.couldRemove, ['my-tool']);
});
