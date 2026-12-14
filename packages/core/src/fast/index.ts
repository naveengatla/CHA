import fs from 'node:fs';
import path from 'node:path';
import type { ParsedDockerfile, Instruction, Stage } from '../understand/dockerfile';
import type { Profile } from '../knowledge/profiles';
import { repoName, loadProfiles } from '../knowledge/profiles';
import { parseImageRef, compatibleTag, resolveDigest, withDigest, NODE_LTS_TARGET } from './versions';
import { distroOf, isKubeflow } from './distro';
import { parseDockerfile, SECRETISH } from '../understand/dockerfile';
import { lineFixes, applyLineFixes, LineFix, changeKey, stageRole } from './lines';
import { quickRuntimeOpts } from './runtime';
export { cleanRun, lineFixes, applyLineFixes, resolveLineFixes, changeKey } from './lines';
export type { LineFix } from './lines';

export interface Settings {
  preferDistroless: boolean; /** Never split into stages: the safest "refreshed" candidate. */ inPlace?: boolean; /** Quick harden: slim runtimes only, whatever preferDistroless says. */ quick?: boolean;
  /** Per change key: true applies it. A rejected change stays listed with applied: false. Undefined applies everything. */
  decide?: (key: string) => boolean;
  /** Image ref → digest, used before `resolve` (stored pins: a rebuild needs no network). */
  pins?: Record<string, string>;
}
/**
 * A Change with `fix` is a line fix (replaces lines of the original Dockerfile); all others are structural.
 * `key`: the decision key (see changeKey); fast() always sets it, Deep's own candidate changes have none.
 */
export interface Change { rule: string; title: string; reason: string; tested: false; applied: boolean; key?: string; fix?: LineFix }
/** `pins`: every digest fast() looked up in this call (stored or resolved); always set by fast(). */
export interface FastResult { proposed: string; changes: Change[]; extraFiles: Record<string, string>; pins?: Record<string, string> }
/** `root`: the Dockerfile's folder. `dockerfileName`: its file name, so `<name>.dockerignore` counts too. */
export interface FastInput { root: string; dockerfileName?: string; dockerfileText: string; dockerfile: ParsedDockerfile; profile: Profile | null; user: string }
type Resolve = (ref: string) => Promise<string | null>;

export const HEADER = '# Suggested by CHA: rule-based, NOT built or tested. Review before use.';
const BUILD_TOOLS = new Set(['gcc', 'g++', 'make', 'build-essential', 'build-base', 'musl-dev', 'linux-headers', 'git', 'curl', 'wget', 'pkg-config', 'cmake', 'autoconf', 'automake', 'libtool']);
const SHIPPED_ONLY = new Set(['FROM', 'CMD', 'ENTRYPOINT', 'EXPOSE', 'USER', 'HEALTHCHECK', 'LABEL', 'STOPSIGNAL', 'VOLUME']);

const exec = (a: string[]) => '[' + a.map(s => JSON.stringify(s)).join(', ') + ']';

/** Exec-form array for CMD/ENTRYPOINT args; null when shell features are used. */
export function toExec(args: string): string[] | null {
  if (args.startsWith('[')) { try { return JSON.parse(args); } catch { return null; } }
  return /[|&;<>$`*?(){}\\'"]/.test(args) ? null : args.split(/\s+/).filter(Boolean);
}

/** Bases with no shell or package manager: never add RUN to them. */
export const noShell = (base: string) => distroOf(base).family === 'none';
const osUpdate = (base: string) => distroOf(base).update;

/** apk/apt flags whose next word is a value, not a package. */
const VALUE_FLAGS = new Set(['--virtual', '-t', '--repository', '-X']);
const pkgWords = (s: string) => {
  const words = s.split(/\s+/).filter(Boolean), pkgs: string[] = [];
  let group: string | undefined;
  for (let n = 0; n < words.length; n++) {
    if (VALUE_FLAGS.has(words[n])) { if (words[n] === '--virtual' || words[n] === '-t') group = words[n + 1]; n++; }
    else if (words[n].startsWith('--virtual=')) group = words[n].slice(10);
    else if (!words[n].startsWith('-') && words[n] !== '\\') pkgs.push(words[n]);
  }
  return { pkgs, group };
};

/**
 * OS packages the runtime needs: those installed, minus build tools and anything `apk del` removes again (a --virtual group or names).
 * `script` is the start script's text: curl/wget it names are kept.
 */
function runtimeOsPackages(ins: Instruction[], script = ''): { keep: string[]; dropped: string[] } {
  const all: string[] = [], groups = new Map<string, string[]>(), deleted = new Set<string>();
  for (const i of ins.filter(i => i.keyword === 'RUN')) {
    for (const m of i.args.matchAll(/(?:apt-get install|apk add)\s+([^&;|]+)/g)) {
      const { pkgs, group } = pkgWords(m[1]);
      all.push(...pkgs);
      if (group) groups.set(group, [...(groups.get(group) ?? []), ...pkgs]);
    }
    for (const m of i.args.matchAll(/apk del\s+([^&;|]+)/g))
      for (const w of pkgWords(m[1]).pkgs) for (const p of groups.get(w) ?? [w]) deleted.add(p);
  }
  const needs = ['curl', 'wget'].filter(t => new RegExp(`\\b${t}\\b`).test(script));
  const uniq = [...new Set(all)];
  const build = (p: string) => (BUILD_TOOLS.has(p) || deleted.has(p)) && !needs.includes(p);
  return { keep: [...new Set([...uniq.filter(p => !build(p)), ...needs])], dropped: uniq.filter(build) };
}

/** Shared with ai/index.ts, whose RUN allow-list accepts exactly this command. */
export const SETUID_CMD = 'find / -xdev -perm /6000 -type f -exec chmod a-s {} + || true';
const SETUID_RUN = `RUN ${SETUID_CMD}`;
const OS_INSTALL = /\b(?:(?:apt-get|apt|dnf|yum|microdnf|zypper)(?:\s+-\S+)*\s+install|apk add)\b/;

/** Whether the setuid strip can run on this base (shell and find); says so when only find is missing. */
function canStrip(base: string, out: Out): boolean {
  const d = distroOf(base);
  if (d.hasShell && !d.hasFind) out.add('setuid', 'Setuid strip skipped: the base has no find', 'The setuid/setgid strip needs the find command, which this base does not have. Install findutils in the image and add the strip yourself if you want it.', false);
  return d.hasShell && d.hasFind;
}

const copySrcs = (i: Instruction) => (i.args.startsWith('[') ? (toExec(i.args) ?? []) : i.args.split(/\s+/)).filter(w => !w.startsWith('--')).slice(0, -1);
/** COPY source with * or ? against one file name (no folders). */
const globMatches = (pattern: string, file: string) => new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]') + '$').test(file);

/** One row per tool: the lock file, the manifest a COPY brings first, the install command and what it becomes. */
/** `note`: why a not-applied tool is only suggested (default: not verified against a real build). */
interface LockTool { lock: string; manifest: string; cmd: string; to: string; skip?: RegExp; when?: (root: string) => boolean; applied: boolean; note?: string }
const berry = (root: string) => fs.existsSync(path.join(root, '.yarnrc.yml'));
const LOCKS: LockTool[] = [
  { lock: 'package-lock.json', manifest: 'package.json', cmd: 'npm install', to: 'npm ci', applied: true },
  { lock: 'pnpm-lock.yaml', manifest: 'package.json', cmd: 'pnpm install', to: 'pnpm install --frozen-lockfile', skip: /--(no-)?frozen-lockfile/, applied: true },
  { lock: 'yarn.lock', manifest: 'package.json', cmd: 'yarn install', to: 'yarn install --immutable', skip: /--(immutable|frozen-lockfile)/, when: berry, applied: true },   // built on real Docker 2026-12-07 (yarn 4.5.3)
  { lock: 'yarn.lock', manifest: 'package.json', cmd: 'yarn install', to: 'yarn install --frozen-lockfile', skip: /--(immutable|frozen-lockfile)/, when: r => !berry(r), applied: true },
  { lock: 'uv.lock', manifest: 'pyproject.toml', cmd: 'uv sync', to: 'uv sync --locked', skip: /--(locked|frozen)/, applied: true },
  // poetry install already installs from poetry.lock; --only main only drops the dev group, which a later step (tests) may need.
  { lock: 'poetry.lock', manifest: 'pyproject.toml', cmd: 'poetry install', to: 'poetry install --only main', skip: /--(only|without|with|no-dev)\b/, applied: false,
    note: 'poetry install already installs exactly what poetry.lock lists. --only main also leaves out the dev group: use it in the image that ships when no later step (such as tests) needs dev dependencies. Needs Poetry 1.2 or newer.' },
  { lock: 'Gemfile.lock', manifest: 'Gemfile', cmd: 'bundle install', to: 'ENV BUNDLE_DEPLOYMENT=1 before bundle install', skip: /BUNDLE_DEPLOYMENT|--deployment/, applied: false,
    note: 'Deployment mode installs exactly what Gemfile.lock lists, but it also installs the gems into vendor/bundle and stays on when the app runs: an app started without bundle exec or require "bundler/setup" then cannot find its gems.' },
];
const installRe = (t: LockTool) => new RegExp(String.raw`\b${t.cmd}((?:\s+--?[\w-]+(?:=\S+)?)*)(?=\s*(?:&&|;|\||$))`, 'g');
const escRe = (s: string) => s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
const manifestRe = (t: LockTool) => new RegExp(String.raw`(^|\s)((?:\./)?)${escRe(t.manifest)}(?=\s)`);
/** Whether one of these COPY/ADDs brings `file` from the project root (`.`, `./` or a matching name/glob). */
const bringsFrom = (copies: Instruction[], file: string) =>
  copies.some(i => copySrcs(i).some(s => s.replace(/^\.\//, '') === '' || s === '.' || globMatches(s.replace(/^\.\//, ''), file)));
/** Whether a context COPY/ADD among these instructions brings `file`. */
const brings = (ins: Instruction[], file: string) => bringsFrom(ins.filter(i => (i.keyword === 'COPY' || i.keyword === 'ADD') && !/--from=/.test(i.args)), file);
type Edit = (text: string) => string;
const then = (m: Map<Instruction, Edit>, i: Instruction, f: Edit) => { const g = m.get(i); m.set(i, g ? t => f(g(t)) : f); };

/**
 * Which install RUNs of a stage can use the lock file (it is in the project and an earlier COPY/ADD brings it), and which COPY of the
 * manifest to widen with the lock file. Each is a text edit per instruction. Says what it did in `out`; tools not verified yet only suggest.
 */
function lockPlan(ins: Instruction[], root: string, out: Out): { rewrite: Map<Instruction, Edit>; widen: Map<Instruction, Edit> } {
  const rewrite = new Map<Instruction, Edit>(), widen = new Map<Instruction, Edit>();
  // Rejected: the install lines stay as written (the change is still listed, below).
  const ok = out.ok('lockfile-install');
  for (const tool of LOCKS) {
    if (!fs.existsSync(path.join(root, tool.lock)) || (tool.when && !tool.when(root))) continue;
    const used = new Set<Instruction>(), widened = new Set<Instruction>();
    ins.forEach((run, n) => {
      if (run.keyword !== 'RUN' || !new RegExp(installRe(tool).source).test(run.args) || tool.skip?.test(run.args)) return;
      if (tool.cmd === 'bundle install' && ins.slice(0, n).some(i => i.keyword === 'ENV' && /BUNDLE_DEPLOYMENT/.test(i.args))) return;
      const copies = ins.slice(0, n).filter(i => (i.keyword === 'COPY' || i.keyword === 'ADD') && !/--from=/.test(i.args));
      const brings = bringsFrom(copies, tool.lock);
      const narrow = copies.find(i => !i.args.startsWith('[') && manifestRe(tool).test(i.args + ' '));
      const to = tool.to;
      if (!brings && !narrow) out.add('lockfile-install', `Copy ${tool.lock} before ${tool.cmd}, then use ${to}`, `${tool.lock} is in the project but no COPY before this ${tool.cmd} brings it into the image, so CHA left it as written. Add the lock file to the COPY and use ${to} for repeatable builds.`, false);
      else if (!tool.applied) out.add('lockfile-install', `Use ${to} (${tool.lock})`, tool.note ?? `${tool.lock} is copied into the image; ${to} installs exactly what it lists and fails if it is out of date. Not applied yet: the flag is not verified against a real build.`, false);
      else {
        used.add(run);
        if (ok) then(rewrite, run, t => t.replace(installRe(tool), `${tool.to}$1`));
        if (!brings && !widened.has(narrow!) && widened.add(narrow!) && ok) then(widen, narrow!, t => t.replace(manifestRe(tool), (_m, sp, dot) => `${sp}${dot}${tool.manifest} ${dot}${tool.lock}`));
      }
    });
    if (used.size && tool.lock === 'uv.lock' && ok) out.add('lockfile-install', 'Add --no-dev to uv sync in the image that ships', 'uv sync --locked keeps the dev group so later steps such as tests still work. If the final image does not need dev dependencies, use uv sync --locked --no-dev there.', false);
    if (used.size) out.add('lockfile-install', `Install from the lock file with ${tool.to}`, `${tool.lock} pins every version, so builds are repeatable and fail if it is out of date.` + (widen.size || widened.size ? ` CHA also added ${tool.lock} to the COPY of ${tool.manifest} where it was missing.` : ''));
  }
  return { rewrite, widen };
}

const applyLocks = (plan: ReturnType<typeof lockPlan>, i: Instruction, t: string) => (plan.widen.get(i) ?? plan.rewrite.get(i) ?? ((x: string) => x))(t);

class Out {
  changes: Change[] = [];
  /** Keys of changes that would apply but were rejected. */
  rejected = new Set<string>();
  /** Stage role of the changes being added (see changeKey). */
  role: string;
  constructor(private decide: Settings['decide'], readonly shipRole: string) { this.role = shipRole; }
  key(rule: string, subject = '') { return changeKey(rule, this.role, subject); }
  /** Whether a change may apply; ask before writing it, then add() it. */
  ok(rule: string, subject = '') { return !this.decide || this.decide(this.key(rule, subject)); }
  /** Lists a change; returns whether to apply it (always false for a suggestion, `applied` false). */
  add(rule: string, title: string, reason: string, applied = true, subject = ''): boolean {
    // Listed once per rule and title (two stages on one base: one pin row); the repeat follows that row's key.
    const same = this.changes.find(c => c.rule === rule && c.title === title);
    const key = same?.key ?? this.key(rule, subject), go = applied && (!this.decide || this.decide(key));
    if (applied && !go) this.rejected.add(key);
    if (!same) this.changes.push({ rule, title, reason, tested: false, applied: go, key });
    return go;
  }
}

async function pin(base: string, rule: 'major' | 'minor', resolve: Resolve, out: Out): Promise<string> {
  const ref = parseImageRef(base), repo = ref.repo;
  if (!ref.tag || ref.tag === 'latest') {
    out.add('pin-base', `Choose a version for ${base}`, 'An unversioned or "latest" base changes under you; CHA cannot pick a compatible version for it.', false, repo);
    return base;
  }
  // Build-tool images (maven:3.9-…) carry the tool's version first, not the runtime's: never widen it to a major.
  if (['maven', 'gradle', 'nginx'].includes(repoName(base))) rule = 'minor';
  const tag = compatibleTag(ref.tag, rule) ?? ref.tag;
  let candidate = `${ref.repo}:${tag}`;
  let digest = await resolve(candidate);
  if (!digest && tag !== ref.tag) { candidate = `${ref.repo}:${ref.tag}`; digest = await resolve(candidate); }   // the wider tag may not exist
  if (!digest) {
    if (!base.includes('@')) out.add('pin-base', `Pin ${base} by digest`, 'Digest not checked (registry not reachable, or the tag does not exist), so the base is left exactly as written.', false, repo);
    return base;
  }
  const pinned = withDigest(candidate, digest);
  if (pinned === base) return base;
  const asWritten = base.split('@')[0];
  // A base already pinned by digest is not an unpinned FROM: its refresh or tag widening has its own rule, which the score ignores.
  const id = base.includes('@') ? 'pin-refresh' : 'pin-base';
  const ok = candidate === asWritten && base.includes('@') ? out.add(id, `Update the digest of ${candidate}`, 'A newer build of the same tag (newer patches) has been published.', true, repo)
    : candidate === asWritten ? out.add(id, `Pin ${candidate} by digest`, 'Pinned so builds are repeatable. Update the digest regularly to get patches.', true, repo)
    : out.add(id, `Change ${asWritten} to ${candidate}, pinned by digest`, `Newest compatible tag (same ${rule} version) instead of a fixed patch, pinned so builds are repeatable. Update the digest regularly to get patches.`, true, repo);
  return ok ? pinned : base;
}

const fill = (tpl: string, v: Record<string, string>) => tpl.replace(/\{(\w+)\}/g, (_, k) => v[k] ?? `{${k}}`);
const lastArg = (ins: Instruction[], kw: string) => [...ins].reverse().find(i => i.keyword === kw)?.args;

function javaMajor(tag: string): string | null {
  return (/temurin-(\d+)/.exec(tag) ?? /jdk-?(\d+)/.exec(tag) ?? /jre-?(\d+)/.exec(tag) ?? /^(\d+)/.exec(tag))?.[1] ?? null;
}

// ---- split: single stage → build + runtime ------------------------------------------------

interface Ctx { input: FastInput; settings: Settings; resolve: Resolve; out: Out; stage: Stage; lines: string[]; wd: string }

function originalText(c: Ctx, i: Instruction): string {
  const t = c.lines.slice(i.line, i.endLine + 1).join('\n');
  const plan = lockPlan(c.stage.instructions, c.input.root, c.out);
  return applyLocks(plan, i, t);
}

async function buildStage(c: Ctx, extra: string[] = []): Promise<string[]> {
  const p = c.input.profile!;
  const base = await pin(c.stage.baseResolved, p.versionRule, c.resolve, c.out);
  const body = c.stage.instructions.filter(i => !SHIPPED_ONLY.has(i.keyword)).map(i => originalText(c, i));
  return ['# Build stage: your original steps (not shipped).', `FROM ${base} AS build`, ...body, ...extra];
}

/** `install`: the runtime's package installs, placed before the setuid strip so it also covers what they bring. */
async function runtimeFrom(c: Ctx, image: string, distroless: boolean, install: string[] = []): Promise<string[]> {
  const pinned = await pin(image, c.input.profile!.versionRule, c.resolve, c.out);
  c.out.add('runtime-base', `Ship on ${image}`, distroless
    ? 'Distroless runtime: no shell, no package manager, far fewer packages to patch.'
    : distroOf(image).family === 'alpine' ? 'The same runtime on Alpine, like the build (musl in both stages), without the build steps.'
    : 'Smaller slim variant of the same runtime.');
  let up = osUpdate(image);
  if (up && !c.out.add('os-updates', 'Apply OS security updates in the runtime image', 'Picks up patches released after the base image was built.')) up = null;
  const strip = canStrip(image, c.out) && c.out.add('setuid', 'Strip setuid/setgid bits in the runtime image', 'Removes a way to gain root from inside the container. Not safe if the app relies on a setuid helper such as ping or sudo. The step runs as root; if your base image starts as a non-root user, this step has no effect.');
  return ['', '# Runtime stage: only what the app needs to run.', `FROM ${pinned}`, ...(up ? [up] : []), ...install, ...(strip ? [SETUID_RUN] : [])];
}

const PAIR = /([A-Za-z_][\w.-]*)=("(?:[^"\\]|\\.)*"|'[^']*'|\S+)/g;

/** ENV args as name/text pairs ("A=1 B=2", or the old "A 1" form). */
function envPairs(args: string): { name: string; text: string }[] {
  if (!/^[A-Za-z_][\w.-]*=/.test(args)) return [{ name: args.split(/\s+/)[0], text: args }];
  return [...args.matchAll(PAIR)].map(m => ({ name: m[1], text: m[0] }));
}

/** Names of secret-looking ENV and ARG values in a stage. */
function secretNames(ins: Instruction[], kw: 'ENV' | 'ARG'): string[] {
  return ins.filter(i => i.keyword === kw).flatMap(i => kw === 'ENV' ? envPairs(i.args).map(p => p.name) : [i.args.split('=')[0].trim()])
    .filter(n => SECRETISH.test(n));
}

/**
 * what the shipped stage keeps from the original besides ENV: EXPOSE, LABEL, STOPSIGNAL, VOLUME and the HEALTHCHECK.
 * A curl/wget health check is rewritten for the runtime's own interpreter (`interp`), because slim and distroless runtimes have neither.
 */
function carryMeta(c: Ctx, interp?: string): string[] {
  const out = c.stage.instructions.filter(i => ['EXPOSE', 'LABEL', 'STOPSIGNAL', 'VOLUME'].includes(i.keyword)).map(i => originalText(c, i));
  const hc = [...c.stage.instructions].reverse().find(i => i.keyword === 'HEALTHCHECK');
  if (!hc) return out;
  const m = /^((?:--\S+\s+)*)CMD\s+([\s\S]+)$/i.exec(hc.args.trim());
  if (!m) return [...out, originalText(c, hc)];   // HEALTHCHECK NONE
  const opts = m[1].trim(), cmd = m[2].trim();
  const words = cmd.startsWith('[') ? toExec(cmd) ?? [] : cmd.split(/\s+/);
  const tool = path.posix.basename((words[0] === 'CMD-SHELL' ? words[1]?.split(/\s+/)[0] : words[0]) ?? '');
  if (tool !== 'curl' && tool !== 'wget') { out.push(originalText(c, hc)); return out; }
  const url = /https?:\/\/[^\s'"\]|;&]+/.exec(cmd)?.[0];
  const probe = !url || !interp ? null
    : /node$/.test(interp) ? [interp, '-e', `fetch(${JSON.stringify(url)}).then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))`]
    : [interp, '-c', `import urllib.request; urllib.request.urlopen(${JSON.stringify(url)}, timeout=5)`];
  if (!probe) {
    c.out.add('healthcheck', `HEALTHCHECK left out: ${tool} is not in the runtime`, `The runtime image has no ${tool}. Check health from your orchestrator (a Kubernetes probe on ${url ?? 'the health path'}), or add a health subcommand to the app and call it in exec form.`, false);
    return out;
  }
  // Rejected: the check is left out (as written, it would fail on a runtime without the tool).
  if (c.out.add('healthcheck', `Keep the HEALTHCHECK, using ${path.posix.basename(interp!)} instead of ${tool}`, `The runtime image has no ${tool}, so the same check (${url}) is made with the app's own interpreter. Nothing is installed for it.`))
    out.push(`HEALTHCHECK ${opts ? opts + ' ' : ''}CMD ${exec(probe)}`);
  return out;
}

function carry(c: Ctx, kw: 'ENV'): string[] {
  const all = c.stage.instructions.filter(i => i.keyword === kw);
  // Secret-looking values are never carried into the shipped stage.
  return all.flatMap(i => {
    const pairs = envPairs(i.args), keep = pairs.filter(p => !SECRETISH.test(p.name));
    if (keep.length === pairs.length) return [originalText(c, i)];
    return keep.length ? [`ENV ${keep.map(p => p.text).join(' ')}`] : [];
  });
}

function osInstall(keep: string[], image: string): string[] {
  if (!keep.length) return [];
  return [distroOf(image).family === 'alpine' ? `RUN apk add --no-cache ${keep.join(' ')}`
    : `RUN apt-get update && apt-get install -y --no-install-recommends ${keep.join(' ')} && rm -rf /var/lib/apt/lists/*`];
}

/**
 * a start that runs a shell script inside the app folder (`["./x.sh"]`, `["/app/x.sh"]`, `["sh","x.sh"]`).
 * It ships on a runtime with a shell (slim or Alpine), never distroless; ENTRYPOINT and CMD are kept as written.
 */
export function shellScriptStart(stage: Stage): string | null {
  const wd = lastArg(stage.instructions, 'WORKDIR');
  const ep = lastArg(stage.instructions, 'ENTRYPOINT'), cmd = lastArg(stage.instructions, 'CMD');
  // Exec form only, so the lines are kept exactly and stay PID 1.
  if (!wd?.startsWith('/') || [ep, cmd].some(a => a !== undefined && !a.startsWith('['))) return null;
  const run = toExec(ep ?? cmd ?? '') ?? [];
  const viaSh = ['sh', '/bin/sh'].includes(run[0]);
  const script = viaSh ? run[1] : run[0];
  // A bare name without sh is looked up on PATH, not in the app folder.
  if (!script?.endsWith('.sh') || (!viaSh && !script.includes('/'))) return null;
  const dir = wd.replace(/\/+$/, '') + '/', abs = path.posix.resolve(dir, script);
  return abs.startsWith(dir) ? abs.slice(dir.length) : null;
}

/** The start script's text, read from the project at its path inside the app folder (the usual `COPY . .`); '' when not found. */
function startScriptText(root: string, stage: Stage): string {
  const rel = shellScriptStart(stage);
  try { return rel ? fs.readFileSync(path.join(root, rel), 'utf8') : ''; } catch { return ''; }
}
/** A start script that drops privileges or chowns at start needs to begin as root: such apps are not split. */
const switchesUser = (root: string, stage: Stage) => /\b(gosu|su-exec|setpriv|chown)\b/.test(startScriptText(root, stage));

/** The runtime for a slim-or-Alpine split: Alpine builds stay on the profile's Alpine image (musl both sides). */
const slimOrAlpine = (c: Ctx, v: Record<string, string>) =>
  fill(distroOf(c.stage.baseResolved).family === 'alpine' ? c.input.profile!.runtimeBases.alpine! : c.input.profile!.runtimeBases.slim!, v);

/** An Alpine (musl) build moves only to an Alpine runtime: DHI has those, Google's distroless does not. */
const sameLibc = (c: Ctx, image: string) => distroOf(c.stage.baseResolved).family !== 'alpine' || image.endsWith('-alpine');

/** The start lines of a shell-script start, exactly as written. */
const startAsWritten = (c: Ctx) => ['ENTRYPOINT', 'CMD'].flatMap(kw => {
  const i = [...c.stage.instructions].reverse().find(x => x.keyword === kw);
  return i ? [originalText(c, i)] : [];
});

/** The base's line adding user 10001; none where useradd is missing (numeric USER 10001 needs no passwd entry). */
const addUser = (image: string) => { const u = distroOf(image).addUser; return u ? [u] : []; };

async function splitNode(c: Ctx): Promise<string[] | null> {
  const p = c.input.profile!;
  const major = /^(\d+)/.exec(parseImageRef(c.stage.baseResolved).tag ?? '')?.[1];
  if (!major) return null;
  const supported = p.distrolessVersions ?? [];
  const oldest = supported.map(Number).sort((a, b) => a - b)[0];
  if (oldest && Number(major) < oldest) c.out.add('major-upgrade', `Move Node from ${major} to ${NODE_LTS_TARGET}`, `Node ${major} is end of life. This is a major upgrade: test your app before applying it.`, false);

  const sh = shellScriptStart(c.stage);
  if (sh && switchesUser(c.input.root, c.stage)) return null;
  if (!sh && lastArg(c.stage.instructions, 'ENTRYPOINT') !== undefined) return null;
  const cmd = toExec(lastArg(c.stage.instructions, 'CMD') ?? '') ?? [];
  if (!sh && cmd.length === 0) return null;
  let script: string[] | null = null;
  if (sh) { /* the script starts the app: never distroless */ }
  else if (cmd[0] === 'node') script = cmd.slice(1);
  else if (cmd[0] === 'npm' && (cmd[1] === 'start' || (cmd[1] === 'run' && cmd[2] === 'start'))) {
    try {
      const start = JSON.parse(fs.readFileSync(path.join(c.input.root, 'package.json'), 'utf8')).scripts?.start ?? '';
      const m = /^node\s+([^|&;<>$`]+)$/.exec(start.trim());
      if (m) script = m[1].trim().split(/\s+/);
    } catch { /* no package.json: keep npm start */ }
  }
  const os = runtimeOsPackages(c.stage.instructions, startScriptText(c.input.root, c.stage));
  const distroless = c.settings.preferDistroless && sameLibc(c, p.runtimeBases.distroless!) && (!p.distrolessVersions || supported.includes(major)) && !!script && os.keep.length === 0;

  const has = (f: string) => fs.existsSync(path.join(c.input.root, f));
  const yarn = has('yarn.lock');
  const prune = has('pnpm-lock.yaml') ? 'pnpm prune --prod' : 'npm prune --omit=dev';
  const out = await buildStage(c, yarn || !c.out.ok('dev-deps') ? [] : ['# CHA: drop devDependencies from what gets shipped.', `RUN ${prune}`]);
  if (yarn) c.out.add('dev-deps', 'Ship without devDependencies', `npm prune would alter a yarn tree (Berry PnP has no node_modules), so CHA left it. ${has('.yarnrc.yml') ? 'Berry: run yarn workspaces focus --production in a separate step.' : 'Yarn v1: run yarn install --production --frozen-lockfile in a separate step.'} Not safe if the app requires a dev dependency at runtime.`, false);
  else c.out.add('dev-deps', 'Ship without devDependencies', `${prune} in the build stage. Not safe if the app requires a dev dependency at runtime.`);
  if (distroless) {
    // Google's distroless starts node by its ENTRYPOINT and runs as 65532; dhi.io/node runs as 1000; a few of its images
    // have an ENTRYPOINT and most do not, so CHA sets it. DHI stopped moving 20-alpine at Node 20.19.0; 20-alpine3.23 has 20.20.2 (checked 2026-12-13).
    const rt = fill(p.runtimeBases.distroless!, { major }).replace('dhi.io/node:20-alpine', 'dhi.io/node:20-alpine3.23'), dhi = rt.startsWith('dhi.io/'), id = dhi ? '1000:1000' : '65532:65532';
    out.push(...await runtimeFrom(c, rt, true),
      `WORKDIR ${c.wd}`, `COPY --from=build --chown=${id} ${c.wd} ${c.wd}`, ...carry(c, 'ENV'), ...carryMeta(c, dhi ? 'node' : '/nodejs/bin/node'), ...(dhi ? ['ENTRYPOINT ["node"]'] : []), `CMD ${exec(script!)}`);
  } else {
    const rt = slimOrAlpine(c, { major });
    // Rejected: no USER, and the app folder is not handed to the node user either.
    const user = c.out.ok('non-root');
    out.push(...await runtimeFrom(c, rt, false, osInstall(os.keep, rt)),
      `WORKDIR ${c.wd}`, `COPY --from=build ${user ? '--chown=node:node ' : ''}${c.wd} ${c.wd}`, ...carry(c, 'ENV'), ...carryMeta(c, 'node'), ...(user ? ['USER node'] : []),
      ...(sh ? startAsWritten(c) : [`CMD ${exec(script ? ['node', ...script] : cmd)}`]));
    // The distroless branch runs as nonroot by its base and adds no change, like Go's.
    c.out.add('non-root', 'Run as node', 'A break-in gets an ordinary user, not root.');
  }
  return out;
}

/** Server commands that are scripts of a package which also runs as `python -m <name>`. */
const PY_MODULES = new Set(['gunicorn', 'uvicorn', 'flask', 'fastapi', 'hypercorn', 'celery', 'streamlit']);

async function splitPython(c: Ctx): Promise<string[] | null> {
  const tag = parseImageRef(c.stage.baseResolved).tag ?? '';
  const minor = /^(\d+\.\d+)/.exec(tag)?.[1];
  const pyCmd = toExec(lastArg(c.stage.instructions, 'CMD') ?? '') ?? [];
  const sh = shellScriptStart(c.stage);
  if (!minor || (!sh && (pyCmd.length === 0 || lastArg(c.stage.instructions, 'ENTRYPOINT') !== undefined))) return null;
  if (sh && switchesUser(c.input.root, c.stage)) return null;
  const os = runtimeOsPackages(c.stage.instructions, startScriptText(c.input.root, c.stage));
  // Rejecting "leave out" ships the build tools too; rejecting "keep" leaves those packages out.
  const leaveOut = os.dropped.length > 0 && c.out.add('build-tools', `Leave ${os.dropped.join(', ')} out of the runtime`, 'Build tools are only needed while installing packages.');
  const keep = os.keep.length && c.out.add('keep-os-packages', `Keep ${os.keep.join(', ')} in the runtime`, 'CHA cannot prove these are build-only, so they stay (unknown means keep).') ? [...os.keep] : [];
  if (os.dropped.length && !leaveOut) keep.push(...os.dropped);
  const user = c.out.ok('non-root');
  const out = await buildStage(c);
  const site = `/usr/local/lib/python${minor}/site-packages`;
  // Docker Hardened Python (Deep's DHI profile): the same minor version with Python in /usr, no shell. The build's /usr/local/bin would bring
  // its own interpreter, so a server script starts as `python -m`. Google's distroless (distrolessVersions set) is never used: its layout differs.
  const start = /^python[\d.]*$/.test(pyCmd[0] ?? '') ? ['python', ...pyCmd.slice(1)] : PY_MODULES.has(pyCmd[0]) ? ['python', '-m', ...pyCmd] : null;
  const p = c.input.profile!;
  if (c.settings.preferDistroless && !p.distrolessVersions && p.runtimeBases.distroless && start && user && !keep.length && sameLibc(c, p.runtimeBases.distroless)) {
    out.push(...await runtimeFrom(c, fill(p.runtimeBases.distroless, { minor }), true), `COPY --from=build ${site} /usr/lib/python${minor}/site-packages`,
      `WORKDIR ${c.wd}`, `COPY --from=build --chown=65532:65532 ${c.wd} ${c.wd}`, ...carry(c, 'ENV'), ...carryMeta(c, 'python'), `CMD ${exec(start)}`);
    return out;
  }
  const rt = slimOrAlpine(c, { minor });
  out.push(...await runtimeFrom(c, rt, false, osInstall(keep, rt)), ...(user ? addUser(rt) : []),
    `COPY --from=build ${site} ${site}`, 'COPY --from=build /usr/local/bin /usr/local/bin',
    `WORKDIR ${c.wd}`, `COPY --from=build ${c.wd} ${c.wd}`, ...carry(c, 'ENV'), ...carryMeta(c, 'python'), ...(user ? ['USER 10001'] : []),
    ...(sh ? startAsWritten(c) : [`CMD ${exec(pyCmd)}`]));
  c.out.add('non-root', 'Run as user 10001', 'A break-in gets an ordinary user, not root.');
  return out;
}

/** Where the build put the binary the image starts: `go build -o`, `go install` (/go/bin), or a path. Null when unknown. */
function goBinary(c: Ctx, start: string): string | null {
  if (path.posix.isAbsolute(start)) return start;
  const name = path.posix.basename(start);
  const runs = c.stage.instructions.filter(i => i.keyword === 'RUN').map(i => i.args);
  for (const r of runs) for (const m of r.matchAll(/go build\b[^&;|]*?\s-o[= ]\s*(\S+)/g)) {
    const file = m[1].endsWith('/') ? m[1] + name : m[1];   // -o into a folder keeps the binary's name
    if (path.posix.basename(file) === name) return path.posix.isAbsolute(file) ? file : path.posix.join(c.wd, file);
  }
  if (start.includes('/')) return path.posix.join(c.wd, start);   // ./server: relative to WORKDIR
  if (runs.some(r => /go install\b/.test(r))) return `/go/bin/${name}`;
  return null;   // a bare name found on PATH, built some way CHA cannot see
}

async function splitGo(c: Ctx): Promise<string[] | null> {
  const ep = toExec(lastArg(c.stage.instructions, 'ENTRYPOINT') ?? '') ?? [];
  const cmd = toExec(lastArg(c.stage.instructions, 'CMD') ?? '') ?? [];
  const run = ep.length ? ep : cmd;
  if (!run[0]) return null;
  const bin = goBinary(c, run[0]);
  if (!bin) return null;
  const name = path.posix.basename(bin);
  const cgo = c.stage.instructions.some(i => /CGO_ENABLED=1/.test(i.args));
  const p = c.input.profile!;
  const out = await buildStage(c);
  if (!cgo) out.splice(2, 0, 'ENV CGO_ENABLED=0');
  if (/^golang:1\.\d+/.test(c.stage.baseResolved))
    c.out.add('go-toolchain', 'Build with the newest Go (golang:1-trixie)', 'The go line in go.mod is a minimum. A newer toolchain removes standard-library CVEs that an old one bakes into the binary. Not safe when the code relies on behavior a newer Go changed (rare; run your tests).', false);
  const image = c.settings.preferDistroless ? (cgo ? 'gcr.io/distroless/base-debian13:nonroot' : p.runtimeBases.distroless!) : p.runtimeBases.slim!;
  const user = !c.settings.preferDistroless && c.out.ok('non-root');
  out.push(...await runtimeFrom(c, image, c.settings.preferDistroless), ...(user ? addUser(image) : []),
    `COPY --from=build ${bin} /app/${name}`, ...carry(c, 'ENV'), ...carryMeta(c), ...(user ? ['USER 10001'] : []),
    `ENTRYPOINT ${exec([`/app/${name}`, ...run.slice(1)])}`, ...(ep.length && cmd.length ? [`CMD ${exec(cmd)}`] : []));
  if (!c.settings.preferDistroless) c.out.add('non-root', 'Run as user 10001', 'A break-in gets an ordinary user, not root.');
  return out;
}

async function splitJava(c: Ctx): Promise<string[] | null> {
  const major = javaMajor(parseImageRef(c.stage.baseResolved).tag ?? '');
  const cmd = toExec(lastArg(c.stage.instructions, 'CMD') ?? lastArg(c.stage.instructions, 'ENTRYPOINT') ?? '') ?? [];
  const j = cmd.indexOf('-jar');
  if (!major || cmd[0] !== 'java' || j < 0 || !cmd[j + 1]) return null;
  const jar = path.posix.isAbsolute(cmd[j + 1]) ? cmd[j + 1] : path.posix.join(c.wd, cmd[j + 1]);
  const dest = `/app/${path.posix.basename(jar)}`, flags = cmd.slice(1, j), args = cmd.slice(j + 2);
  const p = c.input.profile!;
  const distroless = c.settings.preferDistroless && (!p.distrolessVersions || p.distrolessVersions.includes(major)) && flags.length === 0;
  const out = await buildStage(c);
  if (distroless) {
    // Google's distroless runs `java -jar` by its ENTRYPOINT; dhi.io/eclipse-temurin has none.
    const rt = fill(p.runtimeBases.distroless!, { major });
    out.push(...await runtimeFrom(c, rt, true), `COPY --from=build ${jar} ${dest}`,
      ...carry(c, 'ENV'), ...carryMeta(c), `CMD ${exec([...(rt.startsWith('dhi.io/') ? ['java', '-jar'] : []), dest, ...args])}`);
  } else {
    const rt = fill(p.runtimeBases.slim!, { major }), user = c.out.ok('non-root');
    out.push(...await runtimeFrom(c, rt, false), ...(user ? addUser(rt) : []), `COPY --from=build ${jar} ${dest}`,
      ...carry(c, 'ENV'), ...carryMeta(c), ...(user ? ['USER 10001'] : []), `CMD ${exec(['java', ...flags, '-jar', dest, ...args])}`);
    c.out.add('non-root', 'Run as user 10001', 'A break-in gets an ordinary user, not root.');
  }
  return out;
}

/** Binaries named in Cargo.toml: every `[[bin]] name`, the `[package] name` and its `default-run`; null without Cargo.toml. */
function cargoNames(root: string): { bins: string[]; pkg?: string; defaultRun?: string } | null {
  let text: string;
  try { text = fs.readFileSync(path.join(root, 'Cargo.toml'), 'utf8'); } catch { return null; }
  let section = '', pkg: string | undefined, defaultRun: string | undefined;
  const bins: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const h = /^\s*\[\[?\s*([\w.-]+)\s*\]\]?/.exec(line);
    if (h) { section = h[1]; continue; }
    const kv = /^\s*(name|default-run)\s*=\s*["']([\w.-]+)["']/.exec(line);
    if (kv && section === 'bin' && kv[1] === 'name') bins.push(kv[2]);
    if (kv && section === 'package') { if (kv[1] === 'name') pkg ??= kv[2]; else defaultRun = kv[2]; }
  }
  return { bins, pkg, defaultRun };
}

/** The binary the start runs and its args: the binary itself, or `cargo run [--bin x] [-- args]`. Null when CHA cannot tell (-p, --example, several bins). */
function rustStart(run: string[], root: string): { bin: string; args: string[] } | null {
  const names = cargoNames(root);
  if (!names || !run[0]) return null;
  const all = [...names.bins, ...(names.pkg ? [names.pkg] : [])];
  if (run[0] !== 'cargo') { const b = path.posix.basename(run[0]); return all.includes(b) ? { bin: b, args: run.slice(1) } : null; }
  if (run[1] !== 'run') return null;
  const dash = run.indexOf('--'), opts = dash < 0 ? run.slice(2) : run.slice(2, dash), args = dash < 0 ? [] : run.slice(dash + 1);
  if (opts.some(o => /^(-p|--package|--example|--target|--profile)(=|$)/.test(o))) return null;
  const at = opts.findIndex(o => o === '--bin' || o.startsWith('--bin='));
  const bin = at >= 0 ? (opts[at].includes('=') ? opts[at].slice(6) : opts[at + 1])
    : names.defaultRun ?? (names.bins.length > 1 ? undefined : names.bins[0] ?? names.pkg);
  return bin ? { bin, args } : null;
}

/** Debian suite of a rust build image: named in the tag, else the default for that Rust (trixie from 1.89, bookworm from 1.72; checked by digest 2026-12-07). */
function rustSuite(base: string): string {
  const tag = parseImageRef(base).tag ?? '';
  const named = /(trixie|bookworm|bullseye)/.exec(tag)?.[1];
  if (named) return named;
  const minor = /^1\.(\d+)/.exec(tag)?.[1];
  return !minor || Number(minor) >= 89 ? 'trixie' : Number(minor) >= 72 ? 'bookworm' : 'bullseye';
}

async function splitRust(c: Ctx): Promise<string[] | null> {
  const ep = toExec(lastArg(c.stage.instructions, 'ENTRYPOINT') ?? '') ?? [];
  const cmd = toExec(lastArg(c.stage.instructions, 'CMD') ?? '') ?? [];
  const run = ep.length ? ep : cmd;
  const start = rustStart(run, c.input.root);
  const ins = c.stage.instructions;
  const runs = ins.filter(i => i.keyword === 'RUN' || i.keyword === 'ENV').map(i => i.args).join('\n');
  // --target, --profile or CARGO_TARGET_DIR put the binary somewhere else; a cache-mounted target/ is gone after the RUN.
  const cacheTarget = [...runs.matchAll(/--mount=(\S*type=cache\S*)/g)].some(m => /(?:^|,)(?:target|dst|destination)=([^,]*\/)?target\/?(,|$)/.test(m[1]));
  if (!start || cacheTarget || /cargo build[^&;|]*--(target|profile)\b|CARGO_TARGET_DIR/.test(runs) || distroOf(c.stage.baseResolved).family !== 'debian') return null;
  const { bin, args } = start;
  // --locked only when a COPY before the build brings Cargo.lock (else the build would fail).
  const firstBuild = ins.findIndex(i => i.keyword === 'RUN' && /\bcargo build\b/.test(i.args));
  const locked = fs.existsSync(path.join(c.input.root, 'Cargo.lock')) && brings(ins.slice(0, firstBuild < 0 ? ins.length : firstBuild), 'Cargo.lock');
  const flags = (t: string) => [locked && !/--(locked|frozen)\b/.test(t) ? '--locked' : '', /--release\b|\s-r\b/.test(t) ? '' : '--release'].filter(Boolean).join(' ');
  const out = await buildStage(c, firstBuild >= 0 ? [] : [`RUN cargo build${locked ? ' --locked' : ''} --release`]);
  for (let n = 0; n < out.length; n++) if (/\bcargo build\b/.test(out[n]) && flags(out[n])) out[n] = out[n].replace(/\bcargo build\b/g, `cargo build ${flags(out[n])}`);
  c.out.add('rust-build', `Build the release binary with cargo build${locked ? ' --locked' : ''} --release`, `Builds ${bin} at target/release${locked ? ', exactly from Cargo.lock (fails if it is out of date)' : ''}.`);
  if (!/^1(-|$)/.test(parseImageRef(c.stage.baseResolved).tag ?? ''))
    c.out.add('rust-toolchain', 'Build with the newest Rust (rust:1-trixie)', 'A newer toolchain brings compiler and standard-library fixes. Use debian:trixie-slim for the runtime with it. Not safe when the code relies on behavior a newer Rust changed (rare; run your tests).', false);
  const rt = c.input.profile!.runtimeBases.slim!.replace('trixie', rustSuite(c.stage.baseResolved));
  const os = runtimeOsPackages(c.stage.instructions);
  const dest = `/usr/local/bin/${bin}`, user = c.out.ok('non-root');
  out.push(...await runtimeFrom(c, rt, false, osInstall([...new Set(['ca-certificates', ...os.keep])], rt)), ...(user ? addUser(rt) : []),
    `COPY --from=build ${path.posix.join(c.wd, 'target/release', bin)} ${dest}`, ...carry(c, 'ENV'), ...carryMeta(c), ...(user ? ['USER 10001'] : []),
    `ENTRYPOINT ${exec([dest, ...args])}`, ...(ep.length && cmd.length && run[0] !== 'cargo' ? [`CMD ${exec(cmd)}`] : []));
  c.out.add('non-root', 'Run as user 10001', 'A break-in gets an ordinary user, not root.');
  return out;
}

async function splitDotnetWorker(c: Ctx): Promise<string[] | null> {
  const major = /^(\d+)\.\d+/.exec(parseImageRef(c.stage.baseResolved).tag ?? '')?.[1];
  const ep = toExec(lastArg(c.stage.instructions, 'ENTRYPOINT') ?? '') ?? [];
  const cmd = toExec(lastArg(c.stage.instructions, 'CMD') ?? '') ?? [];
  const run = ep.length ? ep : cmd;
  const publish = c.stage.instructions.filter(i => i.keyword === 'RUN').map(i => /dotnet publish\b[^&;|]*?\s(?:-o|--output)[= ]\s*(\S+)/.exec(i.args)?.[1]).find(Boolean);
  if (!major || !publish || run[0] !== 'dotnet' || !run[1]?.endsWith('.dll')) return null;
  const from = path.posix.isAbsolute(publish) ? publish : path.posix.join(c.wd, publish);
  const rt = fill(c.input.profile!.runtimeBases.slim!, { major });
  const appUid = Number(major) >= 8;   // .NET 8+ images ship the app user ($APP_UID)
  const out = await buildStage(c), user = c.out.ok('non-root');
  out.push(...await runtimeFrom(c, rt, false), ...(appUid || !user ? [] : addUser(rt)), 'WORKDIR /app', `COPY --from=build ${from.replace(/\/+$/, '')} /app`,
    ...carry(c, 'ENV'), ...carryMeta(c), ...(user ? [`USER ${appUid ? '$APP_UID' : '10001'}`] : []),
    `ENTRYPOINT ${exec(['dotnet', path.posix.basename(run[1]), ...run.slice(2)])}`, ...(ep.length && cmd.length ? [`CMD ${exec(cmd)}`] : []));
  c.out.add('non-root', appUid ? 'Run as $APP_UID' : 'Run as user 10001', 'A break-in gets an ordinary user, not root.');
  return out;
}

const SPLITTERS: Record<string, (c: Ctx) => Promise<string[] | null>> = {
  'node-web': splitNode, 'python-web': splitPython, 'go-static': splitGo, 'java-service': splitJava, rust: splitRust, 'dotnet-worker': splitDotnetWorker,
};

/** Framework and web-server suggestions with the exact lines; never applied (they change ports, layout or need a newer framework). */
function stackSuggestions(input: FastInput, out: Out) {
  const stages = input.dockerfile.stages, final = stages[stages.length - 1];
  const read = (f: string) => { try { return fs.readFileSync(path.join(input.root, f), 'utf8'); } catch { return ''; } };
  const wdOf = (s: Stage) => (lastArg(s.instructions, 'WORKDIR') ?? '/app').replace(/\/+$/, '') || '/app';
  const copies = final.instructions.filter(i => i.keyword === 'COPY' || i.keyword === 'ADD');
  if (!final.fromStage && repoName(final.baseResolved) === 'nginx' && copies.some(i => /\s\/usr\/share\/nginx\/html\/?$/.test(i.args))) {
    if (copies.some(i => /\s\/etc\/nginx\//.test(i.args)))
      out.add('nginx-unprivileged', 'nginx-unprivileged not suggested: a custom nginx config is copied', 'nginx/nginx-unprivileged runs as a non-root user on port 8080. A custom config with listen 80 or a user directive fails there, so CHA did not suggest the swap. To move: listen 8080, drop user, keep the pid file and temp paths under /tmp, then use nginx/nginx-unprivileged.', false);
    else {
      const tag = parseImageRef(final.baseResolved).tag;
      // nginx-unprivileged publishes N, N-alpine, alpine, latest… but not every suite/variant suffix (1-bookworm is missing; checked 2026-12-07).
      const major = /^(\d+)/.exec(tag ?? '')?.[1], alpine = /alpine/.test(tag ?? '');
      const t = major ? major + (alpine ? '-alpine' : '') : alpine ? 'alpine' : null;
      out.add('nginx-unprivileged', 'Serve with nginx/nginx-unprivileged (non-root)', `The same nginx as a non-root user; the port changes from 80 to 8080, so update how clients and your orchestrator reach it. Replace the final FROM and EXPOSE with:\nFROM nginx/nginx-unprivileged${t ? ':' + t : ''}\nEXPOSE 8080`, false);
    }
  }
  const next = ['next.config.js', 'next.config.mjs', 'next.config.ts', 'next.config.cjs'].map(read).join('\n');
  if (/output\s*:\s*['"]standalone['"]/.test(next)) {
    const wd = wdOf(stages.find(s => repoName(s.baseResolved) === 'node') ?? final);
    out.add('nextjs-standalone', 'Ship the Next.js standalone output', `next.config sets output: 'standalone', so the runtime needs only the standalone folder, not node_modules. Runtime stage lines (the port moves to 8080):\nCOPY --from=build ${wd}/.next/standalone ./\n${fs.existsSync(path.join(input.root, 'public')) ? `COPY --from=build ${wd}/public ./public\n` : ''}COPY --from=build ${wd}/.next/static ./.next/static\nENV PORT=8080 HOSTNAME=0.0.0.0\nCMD ["node", "server.js"]`, false);
  }
  if (/spring-boot/.test(['pom.xml', 'build.gradle', 'build.gradle.kts'].map(read).join('\n'))) {
    const run = toExec(lastArg(final.instructions, 'ENTRYPOINT') ?? lastArg(final.instructions, 'CMD') ?? '') ?? [];
    const wd = wdOf(final), j = run.indexOf('-jar');
    const jar = j >= 0 && run[j + 1] ? (path.posix.isAbsolute(run[j + 1]) ? run[j + 1] : `${wd}/${run[j + 1]}`) : `${wd}/app.jar`;
    out.add('spring-layers', 'Ship Spring Boot as layers', `Dependencies change less often than your code; extracted layers let Docker reuse them. Needs Spring Boot 3.3+ (older: -Djarmode=layertools ... extract). Build stage:\nRUN java -Djarmode=tools -jar ${jar} extract --layers --destination extracted\nRuntime stage:\nCOPY --from=build ${wd}/extracted/dependencies/ ./\nCOPY --from=build ${wd}/extracted/spring-boot-loader/ ./\nCOPY --from=build ${wd}/extracted/snapshot-dependencies/ ./\nCOPY --from=build ${wd}/extracted/application/ ./\nENTRYPOINT ["java", "-jar", "${path.posix.basename(jar)}"]`, false);
  }
}

// ---- harden in place ------------------------------------------------------------------------

/** .NET aspnet:X.Y → the profile's minimal runtime: aspnet:X.0-noble-chiseled (Microsoft's distroless), or dhi.io/aspnetcore:X when Deep tries DHI. */
function chiseled(base: string, tpl: string | undefined): string | null {
  const r = parseImageRef(base);
  return tpl && /mcr\.microsoft\.com\/dotnet\/aspnet$/.test(r.repo) && /^\d+\.\d+$/.test(r.tag ?? '') && !r.digest ? fill(tpl, { major: r.tag!.split('.')[0] }) : null;
}

async function hardenInPlace(input: FastInput, resolve: Resolve, out: Out, settings: Settings): Promise<string> {
  const lines = input.dockerfileText.split(/\r?\n/);
  const rule = input.profile?.versionRule ?? 'minor';
  const replace = new Map<number, { end: number; text: string }>();
  const before = new Map<number, string[]>(), after = new Map<number, string[]>();
  const stages = input.dockerfile.stages, final = stages[stages.length - 1];

  let finalBase = final.baseResolved;
  for (const s of stages) {
    out.role = stageRole(stages, s);
    const from = s.instructions[0];
    if (!s.fromStage && /\$/.test(s.base)) out.add('pin-base', `Pin the base of ${s.base} yourself`, 'The base image comes from a build argument, so CHA left the FROM line as written. Pin the final value by digest, or set the argument when you build.', false, parseImageRef(s.base).repo);
    else if (!s.fromStage && !s.unresolved) {
      let base = s.baseResolved;
      const slim = s === final && input.profile?.id === 'dotnet-web' && settings.preferDistroless && !settings.inPlace ? chiseled(base, input.profile!.runtimeBases.distroless) : null;
      if (slim && out.add('runtime-base', `Ship on ${slim}`, slim.startsWith('dhi.io/')
          ? 'Docker Hardened Images .NET runtime: no shell or package manager, runs as nonroot (UID 65532), not $APP_UID. The app must listen above port 1024.'
          : 'Chiseled: Microsoft\'s distroless .NET runtime. No shell or package manager, already runs as the non-root app user. Use -noble-chiseled-extra if the app needs ICU or time zones.'))
        base = finalBase = slim;
      // Look up the base not taken too, so flipping the runtime-base decision later uses stored pins, not the network.
      if (slim) await pin(base === slim ? s.baseResolved : slim, rule, resolve, new Out(undefined, ''));
      const pinned = await pin(base, rule, resolve, out);
      if (pinned !== s.baseResolved) replace.set(from.line, { end: from.endLine, text: lines.slice(from.line, from.endLine + 1).join('\n').replace(s.base, pinned) });
    }
    const plan = lockPlan(s.instructions, input.root, out);
    for (const [i, f] of [...plan.widen, ...plan.rewrite]) replace.set(i.line, { end: i.endLine, text: f(lines.slice(i.line, i.endLine + 1).join('\n')) });
  }
  out.role = out.shipRole;

  const from = final.instructions[0];
  // The draft may already patch the OS in its final stage: never add a second upgrade layer.
  const patched = final.instructions.some(i => i.keyword === 'RUN' && /\b(apt-get|apt)\b.*\b(upgrade|dist-upgrade)\b|\bapk\b.*\bupgrade\b|\b(dnf|yum|microdnf)\b.*\b(upgrade|update)\b/s.test(i.args));
  const wantUp = final.fromStage || patched ? null : osUpdate(finalBase);
  const up = wantUp && out.ok('os-updates') ? wantUp : null;
  // Kubeflow notebook images run as jovyan: patch as root, then switch straight back.
  const kf = !final.fromStage && isKubeflow(finalBase);
  const ref = parseImageRef(finalBase);
  if (!final.fromStage && /(^|\/)(pytorch\/pytorch|nvidia\/cuda)$/.test(ref.repo) && /-devel/.test(ref.tag ?? ''))
    out.add('runtime-variant', `Try ${ref.repo}:${ref.tag!.replace('-devel', '-runtime')} for the final image`, 'The -runtime variant drops the CUDA compiler and headers (several GB). Not safe when the app builds extensions at runtime (JIT, torch.compile with a compiler).', false);
  if (/mcr\.microsoft\.com\/dotnet\//.test(finalBase) && final.instructions.some(i => (i.keyword === 'EXPOSE' && /^80(\/tcp)?$/.test(i.args)) || (i.keyword === 'ENV' && /ASPNETCORE_(URLS|HTTP_PORTS)\W.*\b80\b/.test(i.args))))
    out.add('port-8080', 'Listen on port 8080 instead of 80', 'Set ASPNETCORE_HTTP_PORTS=8080 and EXPOSE 8080, and update how clients reach it. A non-root user binding port 80 works on Docker but is refused on many Kubernetes clusters.', false);
  const minor = /^(\d+)\.\d+$/.exec(ref.tag ?? '')?.[1];
  if (!final.fromStage && /(^|\/)ubi\d*(-minimal|-micro|-init)?$/.test(ref.repo) && minor)
    // UBI publishes no bare major tag (ubi9/ubi:9 is missing); inside the ubi9/ repo, latest tracks the newest 9.x.
    out.add('base-minor', `Use ${ref.repo}:latest for the newest ${minor}.x release`, `A minor tag such as ${ref.tag} gets fixes only while that minor release is current. ${ref.repo}:latest tracks the newest ${minor}.x minor release. Pin it by digest so builds stay repeatable, and update the digest regularly.`, false);
  const wantStrip = !final.fromStage && !final.unresolved && !(kf && final.instructions.some(i => i.keyword === 'USER')) && !final.instructions.some(i => i.keyword === 'RUN' && /-perm \/6000/.test(i.args)) && canStrip(finalBase, out);
  const strip = wantStrip && out.ok('setuid');
  // OS package installs of the final stage that run as root: the setuid strip follows the last one (it would miss what they add),
  // and on UBI the patch joins the first dnf install instead of adding a layer.
  let asRoot = !kf;
  const installs: Instruction[] = [];
  for (const i of final.instructions) {
    if (i.keyword === 'USER') asRoot = /^(root|0)(:|$)/.test(i.args.trim());
    else if (i.keyword === 'RUN' && asRoot && !i.args.startsWith('[') && OS_INSTALL.test(i.args)) installs.push(i);
  }
  const merge = up && distroOf(finalBase).family === 'ubi' ? installs.find(i => /\bdnf\b/.test(i.args)) : undefined;
  if (merge) {
    const text = replace.get(merge.line)?.text ?? lines.slice(merge.line, merge.endLine + 1).join('\n');
    replace.set(merge.line, { end: merge.endLine, text: text.replace(/^(\s*RUN\s+(?:--\S+\s+)*)/i, '$1dnf -y upgrade && ') });
  }
  const lastInstall = installs[installs.length - 1];
  if (strip && lastInstall) after.set(lastInstall.endLine, [...(after.get(lastInstall.endLine) ?? []), SETUID_RUN]);
  const extra = [...(up && !merge ? [up] : []), ...(strip && !lastInstall ? [SETUID_RUN] : [])];
  if (extra.length) after.set(from.endLine, kf ? ['USER root', ...extra, 'USER jovyan'] : extra);
  if (wantUp) out.add('os-updates', 'Apply OS security updates', 'Picks up patches released after the base image was built.');
  if (wantStrip) out.add('setuid', 'Strip setuid/setgid bits in the runtime image', 'Removes a way to gain root from inside the container. Not safe if the app relies on a setuid helper such as ping or sudo. The step runs as root; if your base image starts as a non-root user, this step has no effect.');

  const start = final.instructions.find(i => i.keyword === 'CMD' || i.keyword === 'ENTRYPOINT');
  for (const i of final.instructions.filter(i => i.keyword === 'CMD' || i.keyword === 'ENTRYPOINT')) {
    if (!i.args.startsWith('[')) {
      const e = toExec(i.args);
      if (e && out.add('exec-form', `Exec form for ${i.keyword}`, 'The app becomes PID 1 and receives stop signals.')) replace.set(i.line, { end: i.endLine, text: `${i.keyword} ${exec(e)}` });
    }
  }
  // No USER at all, or an explicit USER root left in place (often added for apt and never switched back).
  const ownUser = final.instructions.some(i => i.keyword === 'USER');
  if ((input.user === 'root' || input.user === '0') && !(kf && !ownUser)) {
    const base = finalBase.toLowerCase(), d = distroOf(finalBase);
    // A base that already creates users: CHA's useradd would clash, and numeric USER 10001 needs no passwd entry.
    const named = d.addUser && !final.instructions.some(i => /\b(useradd|adduser)\b/.test(i.args)) ? [d.addUser] : [];
    // nginx starts as root and drops its workers to the nginx user: the non-root move is the nginx-unprivileged suggestion.
    const user = repoName(base) === 'nginx' ? null : repoName(base) === 'node' ? 'node' : kf ? 'jovyan'
      : base.includes('chiseled') || base.startsWith('dhi.io/') ? null   // .NET chiseled and DHI images already run as a non-root user
      : base.includes('mcr.microsoft.com/dotnet/') ? '$APP_UID'
      : base.includes('distroless') ? (base.includes('nonroot') ? null : '65532')
      : d.family === 'unknown' ? null : d.addUser ? '10001' : '10001:10001';
    if (user) {
      const at = start ? start.line : lines.length;
      if (out.add('non-root', `Run as ${user}`, 'A break-in gets an ordinary user, not root. Not safe if the app must bind ports below 1024 or write to root-owned folders.'))
        before.set(at, [...(before.get(at) ?? []), '# CHA: run as an ordinary user, not root.', ...(user === '10001' ? named : []), `USER ${user}`]);
    } else if (repoName(base) === 'nginx')
      out.add('non-root', 'nginx runs as root', 'nginx starts as root; only its workers run as the nginx user. To run it all as an ordinary user, see the nginx-unprivileged suggestion.', false);
    else if (d.family === 'unknown')
      out.add('non-root', 'Add an ordinary user and switch to it', 'CHA does not know how this base image adds users, so it added no USER. Create a user with a numeric UID (for example 10001), then add USER with that UID before the start command.', false);
  }

  const result: string[] = [HEADER];
  // A file CHA wrote before (Deep or Quick) starts with its own header: replace it, don't stack a second one.
  let n = 0;
  while (n < lines.length && /^# (Recommended by CHA|Suggested by CHA|Build stage:|Runtime stage:)/.test(lines[n])) n++;
  for (; n < lines.length; n++) {
    result.push(...(before.get(n) ?? []));
    const r = replace.get(n);
    if (r) { result.push(r.text); result.push(...(after.get(r.end) ?? [])); n = r.end; continue; }
    result.push(lines[n]);
    result.push(...(after.get(n) ?? []));
  }
  result.push(...(before.get(lines.length) ?? []));
  return result.join('\n').replace(/\n*$/, '\n');
}

/**
 * The shipped stage's VOLUME folders, given to the user CHA switched to: a new volume copies the folder's owner from the image.
 * The RUN goes before the first VOLUME while still root (older builders drop changes made after it), else before the last USER.
 */
function chownVolumes(proposed: string, out: Out): string {
  const lines = proposed.split('\n');
  const from = lines.map(l => /^FROM\s/i.test(l)).lastIndexOf(true);
  const base = /^FROM\s+(?:--\S+\s+)*(\S+)/i.exec(lines[from] ?? '')?.[1] ?? '';
  // VOLUME text can come from outside CHA (an AI-written Deep winner): only plain absolute paths, single-quoted in the RUN.
  const dirs = quickRuntimeOpts({ proposed, changes: [] }).volumes.filter(d => /^\/[\w.\-/]*$/.test(d));
  const users = lines.flatMap((l, n) => n > from && /^USER\s/i.test(l) ? [n] : []);
  const user = users.length ? lines[users[users.length - 1]].split(/\s+/)[1] : undefined;
  if (!user || !/^([A-Za-z_][\w.-]*|\d+)(:([A-Za-z_][\w.-]*|\d+))?$/.test(user) || !dirs.length || !distroOf(base).hasShell || isKubeflow(base)) return proposed;
  let at = users[users.length - 1], root = true;
  for (let n = from + 1; n < at; n++) {
    if (/^USER\s/i.test(lines[n])) root = /^(root|0)(:|$)/.test(lines[n].split(/\s+/)[1] ?? '');
    else if (/^VOLUME\s/i.test(lines[n])) { if (root) at = n; break; }
  }
  const owner = user.includes(':') ? user : /^\d+$/.test(user) ? `${user}:${user}` : user;
  if (!out.add('volume-owner', 'Give the new user its VOLUME folders', `A new volume starts with the owner the folder has in the image. Owned by root, ${dirs.join(', ')} would not be writable for ${user}.`)) return proposed;
  const q = dirs.map(d => `'${d}'`).join(' ');
  lines.splice(at, 0, `RUN mkdir -p ${q} && chown ${owner} ${q}`);
  return lines.join('\n');
}

// ---- entry ---------------------------------------------------------------------------------

const DOCKERIGNORE = ['.git', '.env', '.env.*', '*.pem', '*.key', 'node_modules', '__pycache__', '*.pyc', '.venv', 'target', 'dist', '.cha', '*.log'];

/** First path segment of every COPY/ADD source taken from the build context (not --from copies). */
function copySources(d: ParsedDockerfile): Set<string> {
  const out = new Set<string>();
  for (const s of d.stages) for (const i of s.instructions) {
    if ((i.keyword !== 'COPY' && i.keyword !== 'ADD') || /--from=/.test(i.args)) continue;
    const words = (i.args.startsWith('[') ? (toExec(i.args) ?? []) : i.args.split(/\s+/)).filter(w => !w.startsWith('--'));
    for (const src of words.slice(0, -1)) out.add(src.replace(/^\.\//, '').split('/')[0]);
  }
  return out;
}

/** Secret mounts, cache mounts, signal handling, JVM memory and OCI labels: advice only (G45, G48, G51-G53, G56). */
function runSuggestions(root: string, stages: Stage[], proposed: string, last: string, out: Out): void {
  const all = stages.flatMap(s => s.instructions);
  const runs = all.filter(i => i.keyword === 'RUN').map(i => i.args);
  const oneLine = (r: string) => { const s = r.replace(/\\\r?\n\s*/g, ' ').replace(/\s*\r?\n\s*/g, ' ').trim(); return s.length > 120 ? s.slice(0, 117) + '...' : s; };
  for (const name of secretNames(all, 'ARG').map(n => n.split(/\s/)[0])) {
    const uses = runs.filter(r => new RegExp(`\\$\\{?${name}\\b`).test(r) && !/type=secret/.test(r));
    if (!uses.length) continue;
    const id = name.toLowerCase();
    out.add('secret-mount', `Mount ${name} as a build secret instead of an ARG`, `The ARG value is kept in the image history. Used by ${uses.length} RUN line(s); change each, for example:\nRUN --mount=type=secret,id=${id},env=${name} ${oneLine(uses[0])}\nand build with:\ndocker build --secret id=${id},env=${name} .\nThen delete the ARG ${name} line.`, false);
  }
  // Cache mounts: only in the build stages of a multi-stage file, while still root (the targets are under /root).
  const buildRuns = stages.slice(0, -1).flatMap(s => {
    let user = 'root';
    return s.instructions.flatMap(i => { if (i.keyword === 'USER') user = i.args.trim(); return i.keyword === 'RUN' && /^(root|0)(:|$)/.test(user) ? [i.args] : []; });
  });
  if (!buildRuns.some(r => /type=cache/.test(r))) {
    const caches: [RegExp, string, string[]][] = [[/\bnpm (ci|install)\b/, 'npm', ['/root/.npm']], [/\bpip3? install\b(?![^&;|]*--no-cache-dir)/, 'pip', ['/root/.cache/pip']], [/\bgo (build|mod download)\b/, 'Go', ['/go/pkg/mod', '/root/.cache/go-build']]];
    for (const [re, tool, dirs] of caches) if (buildRuns.some(r => re.test(r)))
      out.add('cache-mount', `Cache ${tool} downloads between builds`, `Faster rebuilds, and the cache stays out of the image. Add to the install RUN: ${dirs.map(d => `--mount=type=cache,target=${d}`).join(' ')}`, false);
  }
  const start = [...last.matchAll(/^(?:CMD|ENTRYPOINT)\s+(.+)$/gm)].map(m => m[1]).join(' ');
  if (/^\[?\s*"?(npm|yarn)"?,?\s*"?start/m.test(start)) {
    let script = '<script>';
    try { script = /\bnode\s+(\S+)/.exec(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts?.start ?? '')?.[1] ?? script; } catch { /* no package.json */ }
    out.add('npm-signals', 'Start node directly instead of npm start', `npm does not pass SIGTERM to your app, so stops take the full timeout. Use CMD ["node", "${script}"].`, false);
  }
  // A script start is judged by its text (read like the split does): docker-entrypoint.sh, or a script ending in exec, hands PID 1 to the app. Unreadable: silent.
  const scriptStart = /\.sh\b/.test(start) && !/docker-entrypoint\.sh/.test(start);
  const scriptText = scriptStart ? startScriptText(root, stages[stages.length - 1]) : '';
  const lastCmd = scriptText.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#')).pop() ?? '';
  if (((scriptStart && scriptText && !/^exec\b/.test(lastCmd)) || /supervisord|\bsh"?,\s*"?-c/.test(start)) && !/tini|dumb-init/.test(last))
    out.add('init-process', 'Run an init process as PID 1', 'A shell script or supervisor as PID 1 does not forward signals or reap children. Start with docker run --init, or install tini and use ENTRYPOINT ["tini", "--"].', false);
  if (/\bjava\b/.test(start) && !/MaxRAMPercentage|-Xmx|JAVA_TOOL_OPTIONS/.test(last))
    out.add('jvm-memory', 'Size the JVM heap from the container limit', 'By default the heap is 25% of the container memory limit. Add -XX:MaxRAMPercentage=75 to the java command, or ENV JAVA_TOOL_OPTIONS="-XX:MaxRAMPercentage=75".', false);
  // Only for a published-looking project (a .git folder) whose image has no LABEL at all.
  if (!/^LABEL\s/m.test(proposed) && fs.existsSync(path.join(root, '.git')))
    out.add('oci-labels', 'Add source and revision labels', 'Lets scanners and people trace the image to its code: LABEL org.opencontainers.image.source="<repo url>" org.opencontainers.image.revision="<git sha>" (pass the sha with a build arg).', false);
}

export async function fast(original: FastInput, given: Settings, registry: Resolve = ref => resolveDigest(ref)): Promise<FastResult & { pins: Record<string, string> }> {
  const settings = given.quick ? { ...given, preferDistroless: false } : given;
  const origStages = original.dockerfile.stages, out = new Out(given.decide, stageRole(origStages, origStages[origStages.length - 1]));
  // Stored pins first, so a rebuild needs no network; `pins` collects every digest used.
  const pins: Record<string, string> = {};
  const resolve: Resolve = async ref => { const d = given.pins?.[ref] ?? await registry(ref); if (d) pins[ref] = d; return d; };
  // Pre-pass: line fixes on the original, then the structural work on the fixed text. Pins stay with pin() below.
  const fixes = lineFixes(original).filter(c => !c.fix!.lookup).map(c => given.decide && !given.decide(c.key!) ? { ...c, applied: false } : c);
  const applied = fixes.filter(c => c.applied);
  const fixedText = applyLineFixes(original.dockerfileText, applied);
  const input = applied.length ? { ...original, dockerfileText: fixedText, dockerfile: parseDockerfile(fixedText) } : original;
  const stages = input.dockerfile.stages;
  const p = input.profile;
  let proposed: string | null = null, splitDropped = false;

  const wd = stages.length === 1 ? lastArg(stages[0].instructions, 'WORKDIR') : undefined;
  // Split only when CHA can see where the app lives (absolute WORKDIR). An Alpine (musl) build splits only onto the profile's Alpine runtime, never Debian.
  // A CPU ML app on a plain python image has no CUDA to protect: the same Python on -slim keeps every package.
  const mlOnPython = p?.id === 'ml-gpu' && stages.length === 1 && repoName(stages[0].baseResolved) === 'python';
  const sp = mlOnPython ? loadProfiles().find(x => x.id === 'python-web') ?? null : p;
  const alpineStuck = stages.length === 1 && distroOf(stages[0].baseResolved).family === 'alpine' && !sp?.runtimeBases.alpine;
  // A base from a build argument (FROM python:${V}) is left as written: the split would drop the ARG line.
  const argBase = /\$/.test(stages[0].base);
  if (!settings.inPlace && stages.length === 1 && sp && sp.stance !== 'patch-and-harden-only' && !stages[0].unresolved && !argBase && SPLITTERS[sp.id]
    && wd?.startsWith('/') && !alpineStuck) {
    const lines = input.dockerfileText.split(/\r?\n/);
    const body = await SPLITTERS[sp.id]({ input: { ...input, profile: sp }, settings, resolve, out, stage: stages[0], lines, wd });
    const [title, reason] = ['Split into build and runtime stages', 'Compilers, package managers and sources stay in the build stage; only the app ships.'];
    // The split cannot do without its runtime image, its release build or its exec-form start: rejecting one hardens in place.
    const blockers = out.changes.filter(c => (c.rule === 'runtime-base' || c.rule === 'rust-build') && !c.applied);
    const blocked = blockers.length > 0 || (stages[0].instructions.some(i => (i.keyword === 'CMD' || i.keyword === 'ENTRYPOINT') && !i.args.startsWith('[')) && !out.ok('exec-form'));
    if (body && !blocked && out.add('multi-stage', title, reason)) {
      proposed = [HEADER, ...body].join('\n') + '\n';
    } else {
      out.changes.length = 0;
      if (!body) out.rejected.clear();
      else {
        // Rejected split: its children vanish. Held back by a rejected change it needs: both are listed, not applied.
        const wanted = out.ok('multi-stage');
        out.add('multi-stage', title, reason, !wanted);
        if (wanted) out.changes.push(...blockers);
        splitDropped = true;
      }
    }
  }
  // static-site: nginx is already the runtime, nothing is built to split off.
  if (!proposed && !splitDropped && !settings.inPlace && stages.length === 1 && sp?.stance !== 'patch-and-harden-only' && sp?.id !== 'static-site' && !stages[0].unresolved) {
    const why = argBase ? 'the base image comes from a build argument' : !sp || !SPLITTERS[sp.id] ? 'workload not recognised' : alpineStuck ? 'Alpine base'
      : !wd?.startsWith('/') ? 'no absolute WORKDIR' : shellScriptStart(stages[0]) && switchesUser(input.root, stages[0]) ? 'the start script switches users itself'
      : 'start command not recognised';
    out.add('not-split', `Not split into build and runtime stages: ${why}`, 'Quick harden ships the app on a slim runtime only when it can see the workload, an absolute WORKDIR for the app and a glibc base (Node and Python on Alpine stay on Alpine). The fixes below are made in place.', false);
  }
  if (proposed) {
    const s = stages[0];
    const start = s.instructions.filter(i => i.keyword === 'CMD' || i.keyword === 'ENTRYPOINT');
    if (start.some(i => !i.args.startsWith('['))) out.add('exec-form', 'Exec form for the start command', 'The app becomes PID 1 and receives stop signals.');
    // Files the original put outside the app folder do not reach the split runtime unless copied: say so.
    const runtime = proposed.split(/^FROM /m).pop() ?? '';
    for (const i of s.instructions.filter(i => (i.keyword === 'COPY' || i.keyword === 'ADD') && !/--from=/.test(i.args))) {
      const dest = i.args.split(/\s+/).pop()!.replace(/\/+$/, '');
      if (dest.startsWith('/') && wd && !(dest + '/').startsWith(wd.replace(/\/+$/, '') + '/') && !runtime.includes(dest))
        out.add('not-copied', `Check ${dest}: it is not copied into the runtime stage`, `The original ${i.keyword}s files there, but the runtime stage only gets the app. Add "COPY --from=build ${dest} ${dest}" if the app needs them.`, false);
    }
  }
  if (!proposed) proposed = await hardenInPlace(input, resolve, out, settings);
  if (out.changes.some(c => c.rule === 'non-root' && c.applied)) proposed = chownVolumes(proposed, out);

  // Suggestions read off the shipped (last) stage of the proposal; never applied.
  const last = proposed.split(/^FROM /m).pop() ?? '';
  const lastUser = [...last.matchAll(/^USER\s+(\S+)/gm)].pop()?.[1];
  if (/^(COPY|ADD)\s[^\n]*--chown=(?!root\b|0\b)/m.test(last))
    out.add('root-owned-app', 'Keep the app files owned by root', `${out.changes.some(c => c.rule === 'multi-stage' && c.applied) && !/--chown=/.test(input.dockerfileText) ? 'CHA gave the app user its folder (--chown) because the original ran as root and may write there. ' : ''}Files owned by the app user can be rewritten by a break-in. If the app does not write into its folder, drop --chown (root-owned, world-readable) and keep only data folders writable. Deep harden checks this by running the app.`, false);
  const low = [...last.matchAll(/^EXPOSE\s+(.+)$/gm)].flatMap(m => m[1].split(/\s+/)).map(p => parseInt(p, 10)).filter(n => n > 0 && n < 1024);
  if (low.length && lastUser && !/^(root|0)(:|$)/.test(lastUser) && !/mcr\.microsoft\.com\/dotnet\//.test(last.split('\n')[0]))
    out.add('port-1024', `Listen on a port above 1024 instead of ${low.join(', ')}`, 'A non-root user cannot bind ports below 1024 on many Kubernetes clusters. Move the app to 8080 (or similar) and update how clients reach it.', false);

  stackSuggestions(input, out);

  // Advice below quotes line numbers of the original file.
  const all = original.dockerfile.stages.flatMap(s => s.instructions);
  const envSecrets = secretNames(all, 'ENV'), argSecrets = secretNames(all, 'ARG');
  // A new secret name gives a new key, so it needs a new decision.
  const names = (n: string[]) => [...new Set(n)].sort().join(',');
  if (envSecrets.length) out.add('secrets', `Secrets in ENV: ${envSecrets.join(', ')}`, `ENV values stay in the image and its history, readable by anyone who can pull it. Pass them at run time (docker run -e, a Kubernetes Secret) or use RUN --mount=type=secret while building.${proposed.split(/^FROM /m).length > 2 && stages.length === 1 ? ' CHA left them out of the runtime stage.' : ''}`, false, names(envSecrets));
  if (argSecrets.length) out.add('secrets', `Secret build args: ${argSecrets.join(', ')}`, 'Build arg values are kept in the image history. Use RUN --mount=type=secret instead.', false, names(argSecrets));
  for (const i of all.filter(i => i.keyword === 'ADD' && /https?:\/\//.test(i.args) && !/--checksum=/.test(i.args)))
    out.add('add-checksum', `Verify the download in line ${i.line + 1}`, 'A remote ADD without --checksum=sha256:… trusts whatever the server returns. Add --checksum, or download in the build stage and check the hash.', false);
  runSuggestions(input.root, original.dockerfile.stages, proposed, last, out);

  const extraFiles: Record<string, string> = {};
  const ignores = ['.dockerignore', ...(input.dockerfileName ? [`${input.dockerfileName}.dockerignore`] : [])];
  if (!ignores.some(f => fs.existsSync(path.join(input.root, f)))) {
    const copied = copySources(input.dockerfile);
    if (out.add('dockerignore', 'Add a .dockerignore', 'Keeps .git, .env files, keys and local build output out of the build context and the image.'))
      extraFiles['.dockerignore'] = DOCKERIGNORE.filter(e => !copied.has(e)).join('\n') + '\n';
  }
  const changes = [...fixes, ...out.changes];
  // Everything that would apply was rejected: the original, byte for byte (no header, no line-ending changes).
  if (given.decide && (out.rejected.size || applied.length < fixes.length) && !changes.some(c => c.applied)) return { proposed: original.dockerfileText, changes, extraFiles: {}, pins };
  return { proposed, changes, extraFiles, pins };
}
