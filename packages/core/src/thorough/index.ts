import fs from 'node:fs';
import path from 'node:path';
import { run, Runner, cancellable, throwIfCancelled } from '../docker/run';
import { understand, readProject, fastInput, parseInspect, writeBuildFile, BASE_LABEL, SECRETISH, UnderstandOptions, UnderstandResult } from '../understand';
import { scanImage, cacheDir, classifyFindings, weightedRisk, layersKey, parseSyft, Finding } from '../understand/scan';
import { fast, Change, HEADER, noShell, shellScriptStart } from '../fast';
import { distroOf } from '../fast/distro';
import { parseDockerfile, textHash, keepOwnDirectives } from '../understand/dockerfile';
import type { ScanSummary } from '../overview';
import { resolveDigest } from '../fast/versions';
import { observe, compare, Behaviour, Comparison, ObserveContext } from './behavior';
import { OwnerContext, readContext, validateContext } from './context';
import { inspectFiles, ImageChecks } from './imagefiles';
import { usedPackages } from './usage';
import { trimPlan, simulatePurge, trimmedDockerfile, trimSkipReason } from './trim';
import { renderReport } from '../report/markdown';
import { summarizeUnderstand } from '../report/text';
import { AiBackend, describePurpose, basesAreTrusted, disallowed } from '../ai';
import { runAgent, formatStep, formatLog, AiLog } from '../ai/agent';
import { lookupImage, ImageLookup } from '../docker/lookup';
import { autoCleanup, CLEANUP_V } from '../cleanup';
import { runProof, checkKey } from '../runproof';
import { load } from '../decisions';   // circular, used only at run time

export interface ThoroughSettings { preferDistroless: boolean; tryAll?: boolean; /** Docker Hardened Images (needs docker login dhi.io). */ dhi?: boolean }
export interface ThoroughOptions extends UnderstandOptions {
  settings: ThoroughSettings; envFile?: string; healthPath?: string; waitSeconds?: number; ai?: AiBackend;
  /** The owner's context; replaces .cha/context.json next to the Dockerfile. */ context?: OwnerContext;
  /** Check it: test only this candidate (Quick's Dockerfile) next to the original; no other candidates, no trimming, no AI. */ only?: CandidateSpec;
  /** Each AI step as it happens (the VS Code Output panel). */ aiLog?: (line: string) => void;
  /** How often a long build or scan says it is still going (ms, default 15000). */ heartbeatMs?: number;
  /** Images the cleanup after the run never removes (cha.cleanup.keep). Unset: no automatic cleanup, since the keep list is unknown. */ cleanupKeep?: string[];
  /** Cleanup notes (the Output panel); default stderr. */ log?: (line: string) => void;
}

/** What the progress title promises, by workload profile id. */
export function estimate(workload: string | undefined): string {
  if (workload === undefined) return 'about 2 to 12 minutes';
  return workload === 'ml-gpu' ? 'about 10 to 25 minutes' : 'about 2 to 9 minutes (up to 11 when a base image is pulled)';
}
export interface CandidateSpec { name: string; proposed: string; changes: Change[]; extraFiles: Record<string, string>;
  /** Text from outside CHA (MCP) or a model: checked like an AI proposal before anything is built, and run without the user's env file. */ untrusted?: boolean }
export interface Candidate extends CandidateSpec {
  image: string; built: boolean; buildError?: string; sizeBytes?: number; /** User of the built image (USER expanded by Docker). */ user?: string;
  behaviour?: Behaviour; comparison?: Comparison; findings?: Finding[]; risk?: number; accepted: boolean; rejectedBecause?: string;
}
export interface ThoroughResult {
  understand: UnderstandResult; original: { behaviour: Behaviour; sizeBytes: number; risk: number; findings: Finding[] };
  candidates: Candidate[]; winner: Candidate | null; behaviorVerified: boolean; lockedDown: boolean;
  message: string; workDir: string; observedSeconds: number; healthPath?: string; purpose?: string; notes: string[];
  owner?: OwnerContext; imageChecks?: { original?: ImageChecks; winner?: ImageChecks };
  /** Folders under the app folder the original wrote to; undefined when writes were not observed. `writesAppFolder`: it wrote into the app folder itself. */ writable?: string[]; writesAppFolder?: boolean; appDir?: string;
  /** Every AI request of the run (also in ai.log and the report). */ ai?: AiLog;
}
/** A candidate build that may already be running. */
interface Launch { spec: CandidateSpec; c: Candidate; build: Promise<{ ok: boolean; error?: string; sizeBytes?: number; user?: string }>; early: boolean }

export interface ThoroughDeps {
  understand(o: UnderstandOptions): Promise<UnderstandResult>;
  candidates(u: UnderstandResult, s: ThoroughSettings, notes: string[], before?: Before): Promise<CandidateSpec[]>;
  /** untrusted: model-written or outside text, built without secret files in the context. */
  build(dockerfileText: string, image: string, u: UnderstandResult, name: string, extraFiles?: Record<string, string>, untrusted?: boolean): Promise<{ ok: boolean; error?: string; sizeBytes?: number; user?: string }>;
  observe(image: string, ctx: ObserveContext): Promise<Behaviour>;
  scan(image: string, u: UnderstandResult, name: string): Promise<Finding[]>;
  removeImage(image: string): Promise<void>;
  inspectFiles(image: string): Promise<ImageChecks>;
  simulatePurge(image: string, names: string[]): ReturnType<typeof simulatePurge>;
  /** Read-only registry check for the AI agent. */ lookupImage(ref: string): Promise<ImageLookup>;
  /** Digest of an image ref (pins the newest-go candidate); null when unreachable. */ resolve(ref: string): Promise<string | null>;
  /** Removes this Dockerfile's older CHA images and run folders after the result (dockerfile relative to root). */
  cleanup?(root: string, dockerfile: string, keep: string[], log: (line: string) => void): Promise<void>;
}

/** Why outside text may not be built: an untrusted base (named) or the first refused line; null when it may. */
function untrustedProblem(text: string, baseline: string): string | null {
  const stages = parseDockerfile(text).stages;
  if (!stages.length) return 'it has no FROM line';
  const base = stages.find(st => !st.fromStage && st.baseResolved.toLowerCase() !== 'scratch' && !basesAreTrusted(`FROM ${st.baseResolved}\n`));
  if (base) return `line ${base.instructions[0].line + 1}: the base image ${base.baseResolved} is not from a trusted registry`;
  const line = disallowed(text, baseline);
  return line ? `${line} is not in your Dockerfile, Quick harden's output or CHA's safe list` : null;
}

const isRoot = (user: string) => /^(root|0)(:|$)/.test(user) || user === '';
const critHigh = (f: Finding[]) => f.filter(x => x.severity === 'critical' || x.severity === 'high').length;
/** Candidates with no shell or package manager (or with packages removed). */
const MINIMAL = ['hardened-dhi', 'distroless', 'chiseled', 'trimmed-slim'];
/** Start of the last stage of a Dockerfile text. */
const lastStage = (df: string) => [...df.matchAll(/^FROM\s/gim)].pop()?.index ?? 0;
/** A user for the generated `chown`: a plain name or id, optionally `:group`. Anything else could be shell code. */
const PLAIN_USER = /^([A-Za-z_][\w.-]*|\d+)(:([A-Za-z_][\w.-]*|\d+))?$/;

/**
 * Replaces the env file's values with *** in text that goes to the AI model (and ai.log).
 * Values under 4 characters stay: masking "1" or "on" everywhere would garble the text without hiding a secret.
 */
export function masker(envFile?: string): (s: string) => string {
  let values: string[] = [];
  try {
    values = (envFile ? fs.readFileSync(envFile, 'utf8') : '').split(/\r?\n/)
      .map(l => /^\s*(?:export\s+)?[A-Za-z_][\w.-]*\s*=\s*(.*)$/.exec(l)?.[1].trim().replace(/^(["'])(.*)\1$/, '$2') ?? '')
      .filter(v => v.length >= 4).sort((a, b) => b.length - a.length);
  } catch { /* no env file: nothing to mask */ }
  return s => values.reduce((t, v) => t.split(v).join('***'), s);
}

/**
 * Secret-looking KEY=VALUE values in container log lines (DB_PASSWORD=…) become ***, and lines with a long base64 or hex run are dropped
 * (an encoded secret printed by model-written code): logs go to the AI model and the report.
 */
export const maskLogSecrets = (s: string) => s.split('\n').filter(l => !/[A-Za-z0-9+/_-]{40,}/.test(l)).join('\n')
  .replace(/([A-Za-z_][\w.-]*)=(\S+)/g, (m, k: string) => (SECRETISH.test(k) ? `${k}=***` : m));

/** The env file's keys with placeholder values, for candidates built from model or outside text: their code must not see the user's secrets. */
function placeholderEnv(envFile: string, dir: string): string | undefined {
  let keys: string[];
  try { keys = fs.readFileSync(envFile, 'utf8').split(/\r?\n/).map(l => /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*=/.exec(l)?.[1]).filter((k): k is string => !!k); }
  catch { return undefined; }
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'placeholder.env');
  fs.writeFileSync(f, keys.map(k => `${k}=cha-placeholder\n`).join(''));
  return f;
}

/**
 * Folders under the app folder that the app wrote to (from `docker diff`): the parents of what it wrote.
 * Null when it wrote straight into the app folder itself, which then has to stay writable.
 */
export function writableDirs(written: string[], appDir: string): string[] | null {
  const inside = written.filter(p => p.startsWith(appDir + '/') && !/[\x00-\x1f\x7f]/.test(p));
  const parents = new Set(inside.map(p => p.slice(0, p.lastIndexOf('/'))));
  const dirs = new Set<string>();
  for (const p of inside) {
    if (parents.has(p)) continue;   // a folder: what is inside it says where the writes went
    const parent = p.slice(0, p.lastIndexOf('/'));
    if (parent === appDir) return null;
    dirs.add(parent);
  }
  return [...dirs].filter(d => ![...dirs].some(o => d.startsWith(o + '/'))).sort();   // chown -R covers the folders inside
}

/** Owner says the app must run as root: drop the USER lines of the last stage and run as the original user. */
export function keepUser(df: string, user: string): string {
  const at = lastStage(df);
  const last = df.slice(at).replace(/^# CHA: run as an ordinary user, not root\.\r?\n/gm, '').replace(/^USER\s[^\n]*\n?/gim, '');
  return df.slice(0, at) + last.replace(/\n*$/, '\n') + `USER ${user}\n`;
}

/**
 * Rule A: the app files root-owned (COPY --chown=root:root), and only the folders the app writes to owned by its user.
 * 'no-shell' when the runtime has no shell for the mkdir/chown step; null when there is nothing to change.
 */
export function rootOwnedApp(df: string, dirs: string[]): { proposed: string; change: Change } | 'no-shell' | null {
  const at = lastStage(df);
  const last = df.slice(at);
  const user = [...last.matchAll(/^USER\s+(\S+)/gim)].pop()?.[1];
  const fixed = last.replace(/^((?:COPY|ADD)\s[^\n]*?)--chown=(\S+)/gim, (m, pre: string, who: string) => (/^(root|0)(:(root|0))?$/.test(who) ? m : `${pre}--chown=root:root`));
  if (fixed === last && !dirs.length) return null;
  // Distroless and DHI often run as non-root with no USER line: checked before the user.
  let base = /^FROM\s+(?:--\S+\s+)*(\S+)/i.exec(last)?.[1] ?? '';
  try { base = parseDockerfile(df).stages.at(-1)?.baseResolved || base; } catch { /* keep the literal base */ }   // ARG-resolved
  // root ownership needs no shell (COPY --chown=root:root); only making the app's own write folders writable does.
  if (noShell(base)) return dirs.length ? 'no-shell' : { proposed: df.slice(0, at) + fixed, change: { rule: 'root-owned-app', title: 'Keep the app files owned by root', tested: false, applied: true,
    reason: "A break-in cannot rewrite the app. The app wrote nothing into its folder during CHA's run. The behavior check proves the app still works." } };
  if (!user || isRoot(user) || !PLAIN_USER.test(user)) return null;   // USER comes from text CHA may not trust: never spliced into a RUN
  const lines = fixed.split('\n');
  const q = dirs.map(d => `'${d.replace(/'/g, `'\\''`)}'`).join(' ');
  const step = `RUN mkdir -p ${q} && chown -R ${user} ${q}`;
  if (dirs.length && !lines.includes(step)) {
    // After the last COPY/ADD, so no later copy makes those folders root-owned again.
    let copy = lines.map(l => /^(COPY|ADD)\s/i.test(l)).lastIndexOf(true);
    while (copy >= 0 && copy < lines.length - 1 && lines[copy].trimEnd().endsWith('\\')) copy++;   // continued lines
    if (copy < 0) {
      let i = lines.map(l => /^USER\s/i.test(l)).lastIndexOf(true);
      if (i > 0 && lines[i - 1].startsWith('# CHA: run as')) i--;
      lines.splice(i, 0, step);
    } else {
      const before = [...lines.slice(0, copy)].reverse().find(l => /^USER\s/i.test(l))?.split(/\s+/)[1];
      lines.splice(copy + 1, 0, ...(before && !isRoot(before) ? ['USER root', step, `USER ${before}`] : [step]));
    }
  }
  return {
    proposed: df.slice(0, at) + lines.join('\n'),
    change: { rule: 'root-owned-app', title: 'Keep the app files owned by root', tested: false, applied: true,
      reason: `A break-in cannot rewrite the app. ${dirs.length ? `Only ${dirs.join(', ')} (written by the app during CHA's run) stay writable by ${user}.` : `The app wrote nothing into its folder during CHA's run.`} The behavior check proves the app still works.` },
  };
}

/** The developer's Dockerfile before CHA's accepted changes, and the change keys they rejected. */
export interface Before { text: string; rejected: Set<string> }

/** Set when the file on disk is exactly what CHA wrote from its decisions record: a hand edit since then must not be lost. */
function beforeDecisions(u: UnderstandResult): Before | undefined {
  try {
    const rec = load(u.root, path.relative(u.root, u.dockerfilePath!).split(path.sep).join('/'));
    if (!rec || rec.written !== textHash(u.dockerfileText!) || rec.original === u.dockerfileText) return undefined;
    return { text: rec.original, rejected: new Set([...Object.entries(rec.changes), ...Object.entries(rec.deep?.parts ?? {})].filter(([, d]) => d === 'rejected').map(([k]) => k)) };
  } catch { return undefined; }   // no readable record: the file as it is
}

/**
 * Candidates from boldest to safest; identical proposals are tried once. `before`: an accepted Quick split hides the app from the rules that
 * move it to DHI, distroless or chiseled, so those come from the Dockerfile as it was before, without the changes the developer rejected.
 */
export async function defaultCandidates(u: UnderstandResult, s: ThoroughSettings, notes: string[] = [],
  resolve: (ref: string) => Promise<string | null> = ref => resolveDigest(ref), before?: Before): Promise<CandidateSpec[]> {
  if (!before) return candidatesFrom(u, s, notes, resolve);
  const now: string[] = [], then: string[] = [];
  const specs = await candidatesFrom(u, s, now, resolve);
  if ([...before.rejected].some(k => /^multi-stage\b/.test(k))) {
    notes.push(...now, 'You rejected "Split into build and runtime stages", and Docker Hardened Images and distroless need that split. Accept it and run Deep harden again to have them tried.');
    return specs;
  }
  const p = readProject({ root: path.dirname(u.dockerfilePath!), dockerfile: path.basename(u.dockerfilePath!), text: before.text });
  const minimal = (await candidatesFrom({ ...u, dockerfileText: p.dockerfileText, dockerfile: p.dockerfile, profile: p.profile, image: { ...u.image, user: p.user } }, s, then, resolve, k => !before.rejected.has(k)))
    .filter(c => ['hardened-dhi', 'distroless', 'chiseled'].includes(c.name) && !specs.some(x => x.name === c.name));
  // Why DHI or distroless is missing is answered by the Dockerfile that could have used it.
  const base = /^(distroless|Docker Hardened Images)\b/;
  if (minimal.length) notes.push(`${minimal.map(c => c.name).join(', ')}: made from your Dockerfile as it was before you accepted CHA's changes, without the changes you rejected.`);
  notes.push(...then.filter(n => base.test(n)), ...now.filter(n => !base.test(n)));
  return [...minimal, ...specs];
}

async function candidatesFrom(u: UnderstandResult, s: ThoroughSettings, notes: string[], resolve: (ref: string) => Promise<string | null>, decide?: (key: string) => boolean): Promise<CandidateSpec[]> {
  const input = { root: path.dirname(u.dockerfilePath!), dockerfileText: u.dockerfileText!, dockerfile: u.dockerfile!, profile: u.profile, user: u.image.user };
  const specs: CandidateSpec[] = [];
  const p = u.profile;
  if (s.dhi && p?.runtimeBases.dhi && p.stance !== 'patch-and-harden-only') {
    // An Alpine build gets the Alpine variant (same tag plus -alpine), for the workloads CHA splits on Alpine.
    const alpine = p.runtimeBases.alpine && distroOf(u.dockerfile!.stages.at(-1)!.baseResolved).family === 'alpine';
    const dhiProfile = { ...p, runtimeBases: { ...p.runtimeBases, distroless: p.runtimeBases.dhi + (alpine ? '-alpine' : '') }, distrolessVersions: undefined };
    const r = await fast({ ...input, profile: dhiProfile }, { preferDistroless: true, decide }, resolve);
    if (/^FROM dhi\.io\/\S+@sha256:/m.test(r.proposed)) specs.push({ name: 'hardened-dhi', ...r });
    else if (/^FROM dhi\.io\//m.test(r.proposed)) notes.push('Docker Hardened Images is on, but the DHI image was not found or could not be reached. Run "docker login dhi.io" with a free Docker account, then try again.');
  }
  // ML: DHI PyTorch only on the app's exact torch and CUDA versions; never a version change.
  const ml = p?.runtimeBases.dhiMl, final = u.dockerfile?.stages.at(-1);
  if (s.dhi && ml && final && !final.fromStage) {
    const torch = /^(\d+\.\d+)/.exec(u.packages?.find(x => x.name === 'torch')?.version ?? '')?.[1];
    const cuda = /cuda(\d+\.\d+)/.exec(final.baseResolved)?.[1];
    const ref = torch && cuda ? ml.pytorch.replace('{framework}', torch).replace('{cuda}', cuda) : null;
    if (ref && await resolve(ref)) {
      const lines = input.dockerfileText.split(/\r?\n/), at = final.instructions[0].line;
      lines[at] = lines[at].replace(final.base, ref);
      const text = lines.join('\n');
      // Pinning, exec form and the like as in place; the DHI image already runs as a non-root user.
      const r = await fast({ ...input, dockerfileText: text, dockerfile: parseDockerfile(text) }, { preferDistroless: false, inPlace: true }, resolve);
      specs.push({ name: 'hardened-dhi', ...r, changes: [{ rule: 'runtime-base', title: `Ship on ${ref}`, reason: `Docker Hardened PyTorch with the same torch ${torch} and CUDA ${cuda}. No shell or package manager: RUN steps in the final stage will not build on it.`, tested: false, applied: true }, ...r.changes] });
    } else {
      notes.push(`Docker Hardened Images: no DHI PyTorch image for torch ${torch ?? '(not found)'} with CUDA ${cuda ?? '(not in the base tag)'}${ref ? ` (${ref} was not found or not reachable)` : ''}, so no DHI candidate. CHA never changes ML framework or CUDA versions.`);
    }
  }
  const plan: { preferDistroless: boolean; inPlace?: boolean }[] = [
    ...(s.preferDistroless ? [{ preferDistroless: true }] : []), { preferDistroless: false }, { preferDistroless: false, inPlace: true },
  ];
  let notSplit: string | undefined;
  for (const settings of plan) {
    const r = await fast(input, { ...settings, decide }, resolve);
    // Named after what actually changed: Fast falls back to slim or to the same base when it has to.
    const split = r.changes.some(c => c.rule === 'multi-stage');
    const minimal = (t: string) => /distroless|chiseled/.test(t.split(/^FROM /m).pop()?.split('\n')[0] ?? '');
    const shipped = (r.proposed.split(/^FROM /m).pop() ?? '').split('\n')[0];
    const name = minimal(r.proposed) && !minimal(input.dockerfileText) ? (shipped.includes('chiseled') ? 'chiseled' : 'distroless') : split ? 'slim-runtime' : 'same-base-patched';
    if (!specs.some(c => c.proposed === r.proposed)) specs.push({ name, ...r });
    if (!settings.preferDistroless && !settings.inPlace && !split) notSplit = r.changes.find(c => c.rule === 'not-split')?.title.replace(/^Not split into build and runtime stages: /, '');
  }
  // say why the standard candidates that are missing were not tried.
  const stages = u.dockerfile?.stages.length ?? 0, several = 'the Dockerfile already has several stages, and CHA moves only a single-stage one there';
  if (s.dhi && !specs.some(c => c.name === 'hardened-dhi') && !notes.some(n => n.startsWith('Docker Hardened Images'))) {
    const why = !p ? 'the workload was not recognised'
      : p.stance === 'patch-and-harden-only' ? 'ML/GPU images are patched in place'
      : !p.runtimeBases.dhi ? `CHA has no Docker Hardened runtime for ${p.title}`
      : notSplit ? `the Dockerfile could not be split into build and runtime stages (${notSplit})`
      : stages > 1 ? several
      : 'these images have no shell or package manager, so they need a plain start command and no extra OS packages';
    notes.push(`Docker Hardened Images: not tried, because ${why}.`);
  }
  if (s.preferDistroless && !specs.some(c => c.name === 'distroless' || c.name === 'chiseled')) {
    const single = u.dockerfile?.stages.length === 1 ? final : undefined;
    const why = !p ? 'the workload was not recognised'
      : p.stance === 'patch-and-harden-only' ? 'ML/GPU images are patched in place, never moved to distroless'
      : !p.runtimeBases.distroless ? `there is no distroless runtime for ${p.title}`
      : single && shellScriptStart(single) ? 'the start command is a shell script'
      : single && distroOf(single.baseResolved).family === 'alpine' ? 'the build is Alpine (musl) and distroless has no Alpine runtime, so CHA keeps the app on Alpine'
      : notSplit ? `the Dockerfile could not be split into build and runtime stages (${notSplit})`
      : p.id !== 'python-web' && stages > 1 ? several
      : p.id === 'python-web' ? 'distroless Python ships one Python version with its own package layout, so CHA keeps your Python version on slim'
      : p.distrolessVersions ? `distroless needs a plain start command, no extra OS packages, and one of the versions it ships (${p.distrolessVersions.join(', ')})`
      : 'distroless needs a plain start command and no extra OS packages';
    notes.push(`distroless: not tried, because ${why}.`);
  }
  if (!specs.some(c => c.name === 'slim-runtime') && notSplit) notes.push(`slim-runtime and trimmed-slim: not tried, because the Dockerfile could not be split (${notSplit}).`);
  return specs;
}

export function defaultDeps(plain: Runner = run, signal?: AbortSignal): ThoroughDeps {
  const runner = cancellable(plain, signal);
  return {
    understand: o => understand({ ...o, runner, keepImage: true }),   // removed at the end of the run
    candidates: (u, s, notes, before) => defaultCandidates(u, s, notes, undefined, before),
    async build(text, image, u, name, extraFiles, untrusted) {
      // A parser directive picks the frontend image that runs the build: only the user's own (from the saved file) is kept.
      const file = writeBuildFile(u.workDir, `Dockerfile.${name}`, keepOwnDirectives(text, u.dockerfileText ?? ''), path.dirname(u.dockerfilePath!), extraFiles?.['.dockerignore'], untrusted);
      // Label the base, so a later Scan of this image (say the winner) can name it.
      const final = parseDockerfile(text).stages.at(-1);
      const label = final && !final.fromStage && !final.unresolved ? ['--label', `${BASE_LABEL}=${final.baseResolved}`] : [];
      const b = await runner('docker', ['build', '-f', file, '-t', image, ...label, path.dirname(u.dockerfilePath!)], { timeoutMs: 30 * 60_000 });
      if (b.code !== 0) return { ok: false, error: b.stderr.trim().split('\n').slice(-6).join('\n') };
      const i = await runner('docker', ['image', 'inspect', image], { timeoutMs: 30_000 });
      const info = i.code === 0 ? parseInspect(i.stdout) : undefined;
      return { ok: true, sizeBytes: info?.sizeBytes, user: info?.user };
    },
    observe: (image, ctx) => observe(image, ctx, runner),
    async scan(image, u, name) {
      // Identical candidates (same layers) from an earlier run reuse that run's scan.
      let layers: string[] = [];
      try { layers = JSON.parse((await runner('docker', ['image', 'inspect', '--format', '{{json .RootFS.Layers}}', image], { timeoutMs: 30_000 })).stdout) ?? []; } catch { /* no cache */ }
      const s = await scanImage(image, { runner, workDir: path.join(u.workDir, `scan-${name}`), cache: layers.length ? { dir: cacheDir(), key: layersKey(layers) } : undefined })
        .catch(e => { throwIfCancelled(signal); throw e; });
      return classifyFindings(s.findings, [u.image.workdir]);
    },
    async removeImage(image) { await runner('docker', ['image', 'rm', '-f', image], { timeoutMs: 60_000 }); },
    inspectFiles: image => inspectFiles(image, undefined, runner, signal),
    simulatePurge: (image, names) => simulatePurge(image, names, runner),
    lookupImage: ref => lookupImage(ref, runner, fetch, signal),
    resolve: ref => resolveDigest(ref, runner),
    cleanup: (root, dockerfile, keep, log) => autoCleanup(root, dockerfile, keep, plain, log),
  };
}

export async function thorough(o: ThoroughOptions, deps: ThoroughDeps = defaultDeps(o.runner, o.signal)): Promise<ThoroughResult> {
  if (o.healthPath !== undefined && !/^\/[\w\-./~%?=&]*$/.test(o.healthPath)) throw new Error(`Health check path must start with / (got "${o.healthPath}").`);
  const runId = o.runId ?? new Date().toISOString().replace(/[:.]/g, '-');
  // Steps: build, scan, run the original, then build/run/scan per candidate, then the report. The total is known once the candidates are.
  // An estimate until the candidates are known (scan, the original, three candidates, the end), then exact.
  let step = 0, total: number | undefined = 16;
  // Totals only shrink (more candidates found later never push the bar back); the step shown never passes the total.
  const setTotal = (t: number) => { total = Math.min(total ?? t, t); };
  const pos = () => ({ step: Math.min(step, total ?? step), total });
  // A long build or scan repeats "still building (0:45)" so the popup does not look stuck; stopped by the next step, the end or a cancel.
  let beat: ReturnType<typeof setInterval> | undefined;
  const stopBeat = () => { clearInterval(beat); beat = undefined; o.signal?.removeEventListener('abort', stopBeat); };
  const say = (m: string) => {
    stopBeat();
    step++;
    o.progress?.(m, pos());
    const what = /\b(building|scanning)\b/i.exec(m)?.[1].toLowerCase();
    if (!what || !o.progress) return;
    o.signal?.addEventListener('abort', stopBeat, { once: true });
    const t0 = Date.now(), who = m.includes(':') ? `${m.split(':')[0]}: ` : '';
    beat = setInterval(() => {
      const s = Math.floor((Date.now() - t0) / 1000);
      o.progress!(`${who}still ${what} (${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')})`, pos());
    }, o.heartbeatMs ?? 15_000);
    beat.unref?.();
  };
  // The run key signs report.json at the end: a missing home folder or a damaged key fails now, not after the builds.
  checkKey();
  // The owner's context is checked before the long build: a typo in .cha/context.json fails at once.
  let dockerfileDir: string | undefined;
  try { dockerfileDir = path.dirname(readProject({ root: o.root, dockerfile: o.dockerfile }).dockerfilePath); } catch { /* understand() reports it */ }
  const earlyOwner = o.context ? validateContext(o.context) : dockerfileDir ? readContext(dockerfileDir) : undefined;
  // Text from outside CHA is checked against the Dockerfile on disk before anything is built or scanned (milliseconds, no run folder).
  // An unreadable Dockerfile refuses too: the same baseline would be needed after the build.
  if (o.only?.untrusted) {
    let p: ReturnType<typeof readProject>;
    try { p = readProject({ root: o.root, dockerfile: o.dockerfile }); }
    catch (e) { throw new Error(`The Dockerfile you gave cannot be checked: ${e instanceof Error ? e.message : String(e)} Nothing was built.`); }
    // Held to the AI proposals' rules: trusted bases, no new RUN/ADD risks against the on-disk Dockerfile
    // or what Quick harden itself writes for this project (npm ci, runtime apt installs), as the repair baseline does for a failed candidate.
    let baseline = p.dockerfileText;
    try {
      baseline += '\n' + (await fast(fastInput(p), { preferDistroless: false, quick: true }, async () => null)).proposed;   // offline: digests only change FROM lines
    } catch { /* the on-disk Dockerfile alone */ }
    const bad = untrustedProblem(o.only.proposed, baseline);
    if (bad) throw new Error(`The Dockerfile you gave is not allowed: ${bad}. Nothing was built. Only official or trusted base images, and RUN, ADD, COPY --from and shell start lines from your Dockerfile, Quick harden's output or CHA's safe list, can be tested.`);
  }
  const u = await deps.understand({ ...o, runId, progress: m => say(m) }).catch(e => { stopBeat(); throw e; });
  const candidates: Candidate[] = [];
  let winner: Candidate | null = null;
  const aiLog: AiLog | undefined = o.ai && !o.only ? { model: o.ai.name, steps: [], sent: [], tasks: [] } : undefined;
  const mask = masker(o.envFile);
  const launched: Launch[] = [];   // builds started ahead of their turn
  let result: ThoroughResult;
  try {
    result = await runCandidates();
  } finally {
    stopBeat();
    // Written on cancel too: the log keeps every task sent and the AI steps done.
    if (aiLog?.steps.length || aiLog?.tasks.length) {
      try {
        fs.mkdirSync(u.workDir, { recursive: true });
        fs.writeFileSync(path.join(u.workDir, 'ai.log'), formatLog(aiLog));
      } catch { /* the clean-up below matters more than the log file */ }
    }
    // Always clean up, on success and on any error: every built image except the winner, and CHA's copy of the original.
    if (!o.signal?.aborted) say('Removing the images CHA built');
    await Promise.all(launched.map(l => l.build.catch(() => {})));
    for (const c of new Set([...candidates, ...launched.map(l => l.c)])) if (c.built && c !== winner) await deps.removeImage(c.image);
    if (u.image.ref.startsWith('cha-original:')) await deps.removeImage(u.image.ref);
  }
  // Not awaited: the cleanup never delays or fails the result.
  const log = o.log ?? (l => console.error(l));
  const keep = o.cleanupKeep;
  if (deps.cleanup && u.dockerfilePath && keep) {
    const df = path.relative(u.root, u.dockerfilePath).split(path.sep).join('/');
    Promise.resolve().then(() => deps.cleanup!(u.root, df, keep, log)).catch(e => log(`CHA cleanup stopped: ${e instanceof Error ? e.message : String(e)}`));
  }
  return result;

  async function runCandidates(): Promise<ThoroughResult> {
  // The owner's context: given (MCP, CLI) or .cha/context.json next to the Dockerfile.
  const owner = earlyOwner ?? (u.dockerfilePath ? readContext(path.dirname(u.dockerfilePath)) : {});
  const service = u.image.ports.length > 0;
  // Services are watched until their ports answer (fast apps finish in seconds); slow starters such as ML models get up to 2 minutes.
  const observedSeconds = o.waitSeconds ?? (service ? 120 : 20);
  const ctx: ObserveContext = { ports: u.image.ports, healthPath: o.healthPath, envFile: o.envFile, waitSeconds: observedSeconds, runId, check: owner.check };
  const healthy = (b: Behaviour) => b.started && (b.stayedUp || !service);

  let lockedDown = true;
  say(`Running the original image${service ? ` until it answers (up to ${observedSeconds} s)` : ''}`);
  // The original runs while the candidates are worked out and the first one builds (when its Dockerfile does not need the original's run).
  const observeOriginal = async () => {
    let b = await deps.observe(u.image.ref, ctx);
    if (!healthy(b)) {
      const relaxed = await deps.observe(u.image.ref, { ...ctx, lockedDown: false });
      if (healthy(relaxed)) { b = relaxed; lockedDown = false; }
    }
    return b;
  };
  const origP = observeOriginal();
  origP.catch(() => {});
  const notes: string[] = [], candNotes: string[] = [];
  let all: CandidateSpec[];
  try { all = o.only ? [o.only] : await deps.candidates(u, o.settings, candNotes, u.dockerfilePath ? beforeDecisions(u) : undefined); } catch (e) { await origP.catch(() => {}); throw e; }
  // The owner says the app needs a shell or a package manager: images without them are not tried.
  const ownerSkip = owner.needsShell ? 'owner: needs a shell' : owner.needsPackageManager ? 'owner: needs a package manager' : null;
  const skipped: Candidate[] = all.filter(c => ownerSkip && MINIMAL.includes(c.name)).map(c => ({ ...c, image: '', built: false, accepted: false, rejectedBecause: ownerSkip! }));
  const notTried: Candidate[] = [];   // left out because an earlier candidate passed; listed after the tried ones
  const queue = all.filter(c => !skipped.some(x => x.name === c.name));
  /** Starts a build now; the candidate is marked built as soon as its image exists, so clean-up finds it whatever happens next. */
  const launch = (spec: CandidateSpec, early: boolean): Launch => {
    const c: Candidate = { ...spec, image: `cha-candidate:${runId}-${spec.name}`.toLowerCase(), built: false, accepted: false };
    if (early) { if (owner.mustRunAsRoot) c.proposed = keepUser(c.proposed, isRoot(u.image.user) ? '0' : u.image.user); } else adapt(c);
    const build = deps.build(c.proposed, c.image, u, spec.name, spec.extraFiles, spec.untrusted).then(b => { if (b.ok) c.built = true; return b; });
    build.catch(() => {});
    const l = { spec, c, build, early };
    launched.push(l);
    return l;
  };
  // Rule A depends on the original's run unless the first candidate has no shell (or no user) for it: only then may it build before the original is known.
  let ready: Launch | undefined;
  const independent = (p: string) => { try { return typeof rootOwnedApp(owner.mustRunAsRoot ? keepUser(p, isRoot(u.image.user) ? '0' : u.image.user) : p, ['/x']) !== 'object'; } catch { return false; } };
  if (!aiLog && queue.length && independent(queue[0].proposed)) ready = launch(queue[0], true);
  let origB: Behaviour;
  try { origB = await origP; } catch (e) { await ready?.build.catch(() => {}); throw e; }
  throwIfCancelled(o.signal);
  // An original whose port never answered here demands no port from candidates: don't wait 2 minutes on each.
  if (service && !origB.portsAnswering.length && o.waitSeconds === undefined) ctx.waitSeconds = 20;
  const origFindings = [...u.findings.os, ...u.findings.app];
  const original = { behaviour: origB, sizeBytes: u.image.sizeBytes, risk: u.risk, findings: origFindings };

  if (origB.check && !origB.check.passed)
    notes.push(`The owner's check (${owner.check!.method} ${owner.check!.path}) did not pass on the original (status ${origB.check.status ?? 'none'}${origB.check.textFound ? '' : ', expected text missing'}), so it was not required of the candidates.`);
  notes.push(...candNotes);
  // Rule A: app files root-owned, only the folders the original wrote to stay writable.
  const wd = u.image.workdir?.replace(/\/+$/, '');
  const writable = origB.written && wd ? writableDirs(origB.written, wd) : undefined;
  if (writable === null) notes.push(`App files were left owned as they were: the original writes into ${wd} itself, so it must stay writable.`);
  const adapt = (c: Candidate) => {
    if (owner.mustRunAsRoot) c.proposed = keepUser(c.proposed, isRoot(u.image.user) ? '0' : u.image.user);
    if (!writable) return;
    const a = rootOwnedApp(c.proposed, writable);
    if (a === 'no-shell') notes.push(`${c.name}: app files stay owned by the app user, because the app writes into its folder and the runtime image has no shell to make only those folders writable (reported only).`);
    else if (a) { c.proposed = a.proposed; c.changes = [...c.changes.filter(x => x.rule !== 'root-owned-app'), a.change]; }
  };
  // Room for what may be added later (trimmed-slim, newest-go, AI candidates and their agent steps), so the total only shrinks from here: at the end it drops to the exact count.
  const room = (!o.only && u.profile?.id === 'go-static' ? 3 : 0) + (!ownerSkip && u.profile?.removablePackages?.length && queue.some(c => c.name === 'slim-runtime') ? 3 : 0) + (aiLog ? 12 : 0);
  total = step + queue.length * 3 + 3 + room;   // 3: comparing, checking the files, removing the images
  // Removal by observation (decision D3): only after slim-runtime passed with no minimal winner.
  const canTrim = (name: string) => name === 'slim-runtime' && !!u.profile?.removablePackages?.length && !candidates.some(x => x.accepted && MINIMAL.includes(x.name));
  const trimSpec = async (slim: Candidate): Promise<CandidateSpec | null> => {
    const skip = (why: string) => { notes.push(`trimmed-slim: not tried, because ${why}.`); return null; };
    if (ownerSkip) { skipped.push({ name: 'trimmed-slim', proposed: '', changes: [], extraFiles: {}, image: '', built: false, accepted: false, rejectedBecause: ownerSkip }); return null; }
    let sbom: ReturnType<typeof parseSyft>;
    try { sbom = parseSyft(fs.readFileSync(path.join(u.workDir, `scan-${slim.name}`, 'sbom.json'), 'utf8')); } catch { return skip('the package list (SBOM) of slim-runtime could not be read'); }
    const why = trimSkipReason(sbom.distro);
    if (why) return skip(why);
    if (!slim.behaviour?.loaded) return skip('CHA could not see which files the app loaded (it has to keep running during the check)');
    // The HEALTHCHECK text when the Dockerfile has one (packages it names are kept); else whether the image has one.
    // From the parsed last stage: continuation lines (HEALTHCHECK --interval=30s \ / CMD git ...) are joined there.
    let hcText = '';
    try { hcText = (parseDockerfile(slim.proposed).stages.at(-1)?.instructions ?? []).filter(i => i.keyword === 'HEALTHCHECK' && !/^NONE\b/i.test(i.args)).map(i => i.args).join('\n'); } catch { hcText = slim.proposed; /* unparsable: keep anything it names */ }
    const healthcheck = hcText || u.image.healthcheck;
    const plan = trimPlan(u.profile!, usedPackages(slim.behaviour.loaded, sbom.packages), sbom.packages, owner, healthcheck);
    const sim = plan.remove.length ? await deps.simulatePurge(slim.image, plan.remove) : { safe: [], pullsOthers: [] };
    const list = (xs: string[]) => xs.length > 30 ? `${xs.slice(0, 30).join(', ')} and ${xs.length - 30} more` : xs.join(', ');
    notes.push([
      'Removal by observation (trimmed-slim): only what ran during the check was seen, so only packages on CHA\'s known-removable list are removed.',
      sim.safe.length ? `To remove: ${sim.safe.join(', ')}.` : 'Nothing to remove.',
      plan.keep.length ? `Kept: ${plan.keep.map(k => `${k.name} (${k.why})`).join(', ')}.` : '',
      sim.pullsOthers.length ? `Not removed, because purging it would also remove other packages: ${sim.pullsOthers.map(p => `${p.name} (${p.also.join(', ')})`).join(', ')}.` : '',
      plan.couldRemove.length ? `Could remove, you decide (not seen in use, not on the list): ${list(plan.couldRemove)}.` : '',
    ].filter(Boolean).join(' '));
    if (!sim.safe.length) return null;
    return { name: 'trimmed-slim', proposed: trimmedDockerfile(slim.proposed, sim.safe), extraFiles: slim.extraFiles, untrusted: slim.untrusted, changes: [...slim.changes,
      { rule: 'trim-packages', title: `Remove ${sim.safe.join(', ')}`, tested: false, applied: true,
        reason: 'On CHA\'s known-removable list for this kind of app, and none of their files were loaded while the app ran. apt-get -s showed nothing else would go. The behavior check proves the app still works.' }] };
  };
  let untrustedEnv: string | undefined;
  /** Deep's gate, for rule-based and AI candidates alike: build, run next to the original, compare, scan, accept rules. */
  const gate = async (spec: CandidateSpec, label: string, pre?: Launch, onScan?: () => void): Promise<Candidate> => {
    const c: Candidate = pre?.c ?? { ...spec, image: `cha-candidate:${runId}-${spec.name}`.toLowerCase(), built: false, accepted: false };
    if (!pre || pre.early) adapt(c);   // a build started ahead of time is already adapted, or needed no adapting
    candidates.push(c);
    // A failed step skips the candidate's later steps: count them as done so the step number keeps up with the total.
    let left = 3;
    const next = (what: string) => { left--; say(`${label}: ${what}`); };
    const skip = () => { step += left; };
    throwIfCancelled(o.signal);
    next('building');
    const b = await (pre ? pre.build : deps.build(c.proposed, c.image, u, spec.name, spec.extraFiles, spec.untrusted));
    if (b.ok) c.built = true;   // before the cancel check, so clean-up removes the image
    throwIfCancelled(o.signal);
    if (!b.ok) { skip(); c.buildError = b.error; c.rejectedBecause = 'did not build'; return c; }
    c.sizeBytes = b.sizeBytes; c.user = b.user;
    next('running next to the original');
    // Model-written or outside text runs with placeholder values for the env file's keys, never the user's own.
    const envFile = spec.untrusted && ctx.envFile ? (untrustedEnv ??= placeholderEnv(ctx.envFile, u.workDir) ?? '') || undefined : ctx.envFile;
    c.behaviour = await deps.observe(c.image, { ...ctx, envFile, lockedDown, ...(canTrim(c.name) && !ownerSkip ? { collectUsage: true } : {}) });
    c.behaviour.logsTail = maskLogSecrets(mask(c.behaviour.logsTail ?? ''));
    throwIfCancelled(o.signal);
    c.comparison = compare(origB, c.behaviour);
    if (c.comparison.verdict === 'fail') { skip(); c.rejectedBecause = 'behaves differently'; return c; }
    next('scanning for vulnerabilities (1 to 3 minutes; an unchanged image reuses its last scan)');
    onScan?.();
    c.findings = await deps.scan(c.image, u, spec.name);
    throwIfCancelled(o.signal);
    c.risk = weightedRisk(c.findings);
    if (critHigh(c.findings) > critHigh(origFindings)) { c.rejectedBecause = 'more critical/high vulnerabilities than the original'; return c; }
    const dropsRoot = isRoot(u.image.user) && c.user !== undefined && !isRoot(c.user);
    if (c.risk >= original.risk && (c.sizeBytes ?? Infinity) >= original.sizeBytes && !dropsRoot) { c.rejectedBecause = 'no smaller and no safer than the original'; return c; }
    c.accepted = true;
    return c;
  };

  // The AI agent: one bounded loop per run (10 steps, 3 candidates in all), tools lookup_image, read_project, propose, test_candidate.
  let aiProposed = 0;
  const aiTested = new Set<string>();
  const problemOf = (c: Candidate) => mask(c.buildError ?? [...(c.comparison?.notes ?? []), maskLogSecrets(c.behaviour?.logsTail ?? '')].join('\n'));
  // What goes back to the model: summaries only (counts, reasons, truncated error and log tails), env file values masked.
  const verdict = (c: Candidate) => mask([
    `${c.name}: ${c.accepted ? 'ACCEPTED by CHA' : `rejected: ${c.rejectedBecause}`}.`,
    c.sizeBytes !== undefined ? `Size ${Math.round(c.sizeBytes / 1e6)} MB (original ${Math.round(original.sizeBytes / 1e6)} MB). Runs as ${c.user || '?'}.` : '',
    c.findings ? `Critical/high vulnerabilities: ${critHigh(c.findings)} (original ${critHigh(origFindings)}).` : '',
    c.buildError ? `Build error (last lines):\n${c.buildError.slice(-1500)}` : '',
    c.comparison?.notes.length ? `Behavior: ${c.comparison.notes.join(' ')}` : '',
    c.comparison?.verdict === 'fail' && c.behaviour?.logsTail ? `Container log (last lines):\n${maskLogSecrets(c.behaviour.logsTail).slice(-1000)}` : '',
  ].filter(Boolean).join('\n'));
  const readProject = async () => mask([
    `Workload: ${u.profile?.title ?? 'not recognised'}. ${(u.profile?.notes ?? []).join(' ')}`,
    `Original image: ${Math.round(u.image.sizeBytes / 1e6)} MB, runs as ${u.image.user || 'root'}, ports ${u.image.ports.join(', ') || 'none'}, workdir ${u.image.workdir ?? '?'}; critical/high vulnerabilities: ${critHigh(origFindings)}. The original ${origB.started ? (origB.stayedUp ? 'started and kept running' : `started and exited (code ${origB.exitCode})`) : 'did not start'} here.`,
    owner.needsShell || owner.needsPackageManager || owner.mustRunAsRoot ? `Owner says: ${[owner.needsShell && 'needs a shell', owner.needsPackageManager && 'needs a package manager', owner.mustRunAsRoot && 'must run as root'].filter(Boolean).join(', ')}.` : '',
    `Manifest files:\n${u.signals.text.slice(0, 4000)}`,
    candidates.length ? `Candidates so far:\n${candidates.map(verdict).join('\n\n')}` : 'No candidate tested yet.',
  ].filter(Boolean).join('\n\n'));
  const lookupText = async (ref: string) => {
    if (!basesAreTrusted(`FROM ${ref}`)) return `Refused: ${ref} is not a trusted registry, so CHA does not look it up.`;
    const l = await deps.lookupImage(ref);
    const tag = /:([^/:@]+)(@|$)/.exec(ref)?.[1] ?? '';
    const near = (l.tags ?? []).filter(t => !tag || t.startsWith(tag.split(/[.-]/)[0]));
    return JSON.stringify({ ...l, tags: l.tags ? near.slice(-60) : undefined, tagCount: l.tags?.length });
  };
  // Deep's settings bind the agent too: bases the user turned off (or DHI without a login) are named in its goal and refused in propose.
  const offBases = [
    ...(o.settings.preferDistroless ? [] : [{ pattern: /distroless|chiseled|cgr\.dev\//i, why: 'Do not use distroless, chiseled or Chainguard images: "Deep: distroless" is off.' }]),
    ...(o.settings.dhi && all.some(c => c.name === 'hardened-dhi') ? [] : [{ pattern: /^dhi\.io\//i, why: o.settings.dhi ? 'Do not use dhi.io images: CHA already checked them and none fits this Dockerfile.' : 'Do not use dhi.io images: the Docker Hardened Images setting is off, or Docker is not logged in to dhi.io.' }]),
  ];
  const agent = async (goal: string, start: string, sends: string[], at: number) => {
    const steps = 10 - aiLog!.steps.length, cands = 3 - aiProposed;
    if (steps <= 0 || cands <= 0) return;
    say(`AI agent (${o.ai!.name}) is working`);
    const r = await runAgent(o.ai!, {
      goal: [goal, ...offBases.map(b => b.why)].join('\n'), offBases, dockerfileText: start, baseline: start === u.dockerfileText ? start : `${u.dockerfileText}\n${start}`, log: aiLog, proposedBefore: aiProposed, sends,
    }, {
      lookup_image: lookupText, read_project: readProject,
      test_candidate: async spec => { aiTested.add(spec.name); const c = await gate(spec, `AI candidate ${spec.name}`); return { output: verdict(c), stop: c.accepted }; },
    }, { steps, candidates: cands }, o.signal, (line, s) => { o.aiLog?.(line); if (s) o.progress?.(`AI step ${s.n}: ${s.tool}`, pos()); });
    aiProposed += r.proposals.length;
    // Proposals the agent did not test are tested next, like any candidate.
    queue.splice(at + 1, 0, ...r.proposals.filter(p => !aiTested.has(p.name)));
  };
  // AI candidates come after DHI/distroless/chiseled: only when none of those exists, or to repair a failure.
  if (aiLog && o.settings.preferDistroless && !ownerSkip && u.profile && u.profile.stance !== 'patch-and-harden-only' && !queue.some(c => MINIMAL.includes(c.name)) && u.dockerfileText)
    await agent(`Workload: ${u.profile.title}. CHA has no distroless, chiseled or Docker Hardened candidate for it. Write the most minimal runtime that still runs this app. Use read_project for the manifests and lookup_image to check that a base image and tag exist before you propose it.`, u.dockerfileText, [], -1);
  // trimmed-slim is never repaired: its guarantee is that only known-safe listed packages are removed.
  const repairable = (c: Candidate) => !!aiLog && !!u.dockerfileText && !c.name.startsWith('ai-') && !c.name.startsWith('trimmed-slim')
    && (c.rejectedBecause === 'did not build' || c.rejectedBecause === 'behaves differently') && (!!o.settings.tryAll || !candidates.some(x => x.accepted));

  for (let at = 0; at < queue.length; at++) {
    const spec = queue[at];
    // First pass wins (unless tryAll); a trimmed-slim queued after a passing slim-runtime still gets its turn.
    if (!o.settings.tryAll && candidates.some(x => x.accepted) && spec.name !== 'trimmed-slim') {
      const rest = queue.length - at;
      for (const c of queue.slice(at)) notTried.push({ ...c, image: '', built: false, accepted: false, rejectedBecause: 'not tried, because an earlier candidate already passed' });
      say(`Candidate ${candidates.map(x => x.accepted).lastIndexOf(true) + 1} works, so the other ${rest} ${rest > 1 ? 'are' : 'is'} skipped ("Deep: try every candidate" is off)`);
      break;
    }
    const pre = ready?.spec === spec ? ready : undefined;
    ready = undefined;
    // tryAll: build the next candidate while this one is scanned. Not with the AI agent or a possible trimmed-slim, which can change what comes next.
    const prefetch = !!o.settings.tryAll && !aiLog && at + 1 < queue.length && !(spec.name === 'slim-runtime' && u.profile?.removablePackages?.length);
    const c = await gate(spec, `Candidate ${at + 1} of ${queue.length} (${spec.name})`, pre, prefetch ? () => { ready = launch(queue[at + 1], false); } : undefined);
    if (repairable(c)) {
      await agent(`Candidate ${c.name} (its Dockerfile is below) failed in CHA's check: ${c.rejectedBecause}.\n<error>\n${problemOf(c).slice(-3000)}\n</error>\nRepair it, keeping it as minimal as possible.`,
        c.proposed, ['build errors', 'container log lines'], at);
    }
    if (c.accepted && canTrim(c.name)) {
      const t = await trimSpec(c);
      throwIfCancelled(o.signal);
      if (t) queue.splice(at + 1, 0, t);
    }
  }
  const accepted = candidates.filter(c => c.accepted)
    .sort((a, b) => (o.settings.tryAll ? (a.risk! - b.risk!) || ((a.sizeBytes ?? 0) - (b.sizeBytes ?? 0)) : 0));
  // A local until newest-go is done: a cancel during it must still remove the best candidate's image.
  let pick = accepted[0] ?? null;
  /** The candidate newest-go was built on, when it won. */
  let goFrom: string | undefined;
  // trimmed-slim is slim-runtime minus packages: preferred whenever it passed too.
  if (pick?.name === 'slim-runtime') pick = accepted.find(x => x.name === 'trimmed-slim') ?? pick;
  // the best candidate rebuilt on the newest Go; recommended only when it removes critical/high findings.
  if (pick && !o.only && u.profile?.id === 'go-static') {
    const best: Candidate = pick;
    let stages: ReturnType<typeof parseDockerfile>['stages'] = [];
    try { stages = parseDockerfile(best.proposed).stages.filter(st => !st.fromStage && /^golang:1\.\d+/.test(st.baseResolved)); } catch { /* unparsable: no newest-go */ }
    // The stage's own suite (1.22-bookworm → 1-bookworm); trixie when the tag names none.
    const refs = stages.map(st => `golang:1-${/^golang:[^-@]+-([a-z]+)/.exec(st.baseResolved)?.[1] ?? 'trixie'}`);
    if (refs.some(r => r.endsWith('-alpine'))) notes.push('newest-go: not tried, because the Go build is Alpine.');
    else if (stages.length) {
      try {
        const pinned: string[] = [];
        for (const ref of refs) { const d = await deps.resolve(ref); throwIfCancelled(o.signal); if (d) pinned.push(`${ref}@${d}`); }
        const names = [...new Set(refs)].join(', ');
        if (pinned.length < refs.length) notes.push(`newest-go: not tried, because the digest of ${names} could not be looked up (offline or Docker Hub unreachable).`);
        else {
          const lines = best.proposed.split(/\r?\n/);
          stages.forEach((st, i) => { const at = st.instructions[0].line; lines[at] = lines[at].replace(st.base, pinned[i]); });
          const go = await gate({ name: 'newest-go', proposed: lines.join('\n'), extraFiles: best.extraFiles, untrusted: best.untrusted, changes: [...best.changes.filter(x => x.rule !== 'go-toolchain'),
            { rule: 'go-toolchain', title: `Build with the newest Go (${names})`, tested: false, applied: true, key: 'go-toolchain',
              reason: `The go line in go.mod is a minimum. A newer toolchain removes standard-library CVEs that ${stages.map(s => s.baseResolved.split('@')[0]).join(', ')} bakes into the binary. The behavior check proves the app still works; run your tests too.` }] },
            'Newest Go (newest-go)');
          const was = critHigh(best.findings ?? []), now = go.findings ? critHigh(go.findings) : undefined;
          if (go.accepted && now! < was) { pick = go; goFrom = best.name; notes.push(`newest-go: built with ${names}, it passed the behavior check and has ${now} critical/high vulnerabilities against ${was} for ${best.name}, so it is recommended.`); }
          else notes.push(`newest-go: built with ${names} and tested; ${go.accepted ? `it passed but has no fewer critical/high vulnerabilities (${now} against ${was}), so ${best.name} stays recommended` : `not accepted (${go.rejectedBecause}), so ${best.name} stays recommended`}.`);
        }
      } catch (e) {
        throwIfCancelled(o.signal);
        // Optional: a failure here keeps the existing recommendation.
        notes.push(`newest-go: could not be tried (${e instanceof Error ? e.message : String(e)}), so ${best.name} stays recommended.`);
      }
    }
  }
  winner = pick;
  setTotal(step + 3);
  say('Comparing the candidates');
  // Check it tests the text as given, plus CHA's own adjustments: say which.
  const checked = o.only && candidates.find(c => c.name === o.only!.name);
  if (checked && checked.proposed !== o.only!.proposed) {
    const added = checked.changes.filter(x => !o.only!.changes.some(y => y.title === x.title)).map(x => x.title);
    notes.push(`Check it: CHA adjusted the Dockerfile before testing it${added.length ? ` (${added.join('; ')})` : ''}. The tested file is Dockerfile.proposed.`);
  }

  if (winner) {
    winner.proposed = winner.proposed.replace(HEADER, '# Recommended by CHA Deep harden: built, run next to the original and scanned. Still review before use.');
    if ((winner.sizeBytes ?? 0) > original.sizeBytes) {
      const failed = candidates.filter(c => c !== winner && !c.accepted).map(c => `${c.name} (${c.rejectedBecause})`);
      notes.push(`The recommended image is bigger than the original: it is safer, not smaller.${failed.length ? ` Candidates that were not accepted: ${failed.join(', ')}. See the reasons below.` : ''}`);
    }
  }

  // Image checks on the original and the winner; a failure here is reported, not fatal.
  const imageChecks: ThoroughResult['imageChecks'] = {};
  say(`Checking the files inside the original${winner ? ' and the recommended image' : ''} (setuid programs, secrets, caches) and writing the report`);
  try {
    imageChecks.original = await deps.inspectFiles(u.image.ref);
    if (winner) imageChecks.winner = await deps.inspectFiles(winner.image);
  } catch (e) {
    throwIfCancelled(o.signal);
    notes.push(`Image checks could not finish: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Evidence: the SBOMs next to the report (a cached scan restores its sbom.json too).
  fs.mkdirSync(u.workDir, { recursive: true });
  const keep = (from: string, to: string) => { if (fs.existsSync(from)) fs.copyFileSync(from, path.join(u.workDir, to)); };
  // Moved, not copied: one copy of the original's SBOM (it can be 10 MB).
  const origSbom = path.join(u.workDir, 'sbom.json');
  if (fs.existsSync(origSbom)) fs.renameSync(origSbom, path.join(u.workDir, 'sbom-original.json'));
  if (winner) keep(path.join(u.workDir, `scan-${winner.name}`, 'sbom.json'), 'sbom-winner.json');

  async function purpose() {
    if (!o.ai || !aiLog) return undefined;
    const t0 = Date.now(), facts = mask(summarizeUnderstand(u));
    const p = await describePurpose(o.ai, facts, o.signal);
    if (!aiLog.sent.includes('image summary (packages, ports, user)')) aiLog.sent.push('image summary (packages, ports, user)');
    const s = { n: aiLog.steps.length + 1, tool: 'describe_purpose', input: '(image summary)', output: p ?? '(no answer)', seconds: Math.round((Date.now() - t0) / 100) / 10 };
    aiLog.steps.push(s);
    o.aiLog?.(formatStep(s));
    return p ?? undefined;
  }
  const result: ThoroughResult = {
    understand: u, original, candidates: [...skipped, ...candidates, ...notTried], winner, lockedDown, notes, workDir: u.workDir, observedSeconds, healthPath: o.healthPath, owner, imageChecks,
    behaviorVerified: winner?.comparison?.verdict === 'pass',
    purpose: await purpose(), ai: aiLog, writable: writable ?? undefined, writesAppFolder: writable === null || undefined, appDir: wd,
    message: winner
      ? `Recommended: the "${winner.name}" candidate.`
      : o.only ? `${o.only.untrusted ? 'The Dockerfile you gave' : "Quick harden's Dockerfile"} did not pass: ${[...skipped, ...candidates][0]?.rejectedBecause ?? 'it was not tested'}. ${o.only.untrusted ? 'Run Deep harden without a Dockerfile text to let CHA try its own candidates.' : 'Run Deep harden for more options.'}`
      : 'No candidate both kept the behavior CHA could observe and improved on the original, so nothing is recommended.',
  };
  fs.writeFileSync(path.join(u.workDir, 'report.md'), renderReport(result));
  // For the decisions record: how the winner can be rebuilt. Rule-built winners split into parts (their change keys); distroless, chiseled,
  // DHI, trimmed-slim, AI-written and outside text are taken or left as a whole, because fast() cannot reproduce them.
  const recipe = !winner ? undefined : o.only ? (o.only.untrusted ? 'whole' : 'check-it')
    : winner.name === 'newest-go' ? (goFrom === 'slim-runtime' ? 'newest-go' : 'whole')
    : winner.name === 'slim-runtime' || winner.name === 'same-base-patched' ? winner.name : 'whole';
  const keys = winner && [...new Set(winner.changes.filter(c => c.applied && c.key).map(c => c.key!))];
  // Signed as read back (JSON round trip), so decisions can tell CHA's own runs from a report.json someone added to the project.
  const report = JSON.parse(JSON.stringify({ ...result, cleanupV: CLEANUP_V, understand: { ...u, packages: undefined, findings: undefined /* the same list is under original */ }, winner: winner && { ...winner, recipe, keys } }));
  try { report.proof = runProof(path.basename(u.workDir), report); } catch { /* unsigned: the run shows as not confirmed, which asks first */ }
  fs.writeFileSync(path.join(u.workDir, 'report.json'), JSON.stringify(report, null, 2));
  if (winner) {
    fs.writeFileSync(path.join(u.workDir, 'Dockerfile.proposed'), winner.proposed);
    // The sidebar recognises the recommendation once it is accepted (same text on disk).
    const summaryFile = path.join(u.workDir, 'understand.json');
    if (fs.existsSync(summaryFile)) {
      const sev = (x: string) => new Set((winner!.findings ?? []).filter(f => f.severity === x).map(f => f.id)).size;
      const summary: ScanSummary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
      summary.winner = { name: winner.name, sizeBytes: winner.sizeBytes ?? 0, critical: sev('critical'), high: sev('high'), user: winner.user ?? '', textHash: textHash(winner.proposed) };
      fs.writeFileSync(summaryFile, JSON.stringify(summary, null, 2));
    }
  }
  return result;
  }
}
