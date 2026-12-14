import fs from 'node:fs';
import path from 'node:path';
import { understand, readProject, UnderstandOptions, UnderstandResult, Project } from './understand';
import { summarizeUnderstand, summarizeThorough } from './report/text';
import { fast, FastInput, FastResult, Settings, lineFixes, applyLineFixes, resolveLineFixes } from './fast';
import { resolveDigest } from './fast/versions';
import { findDockerfiles } from './understand/dockerfile';
import { score } from './fast/score';
import { runtimeSnippet, quickRuntimeOpts } from './fast/runtime';
import { thorough, ThoroughOptions, ThoroughResult } from './thorough';
import { validateContext } from './thorough/context';

export interface IO { out: (s: string) => void; err: (s: string) => void }
export interface Deps {
  understand: (o: UnderstandOptions) => Promise<UnderstandResult>;
  summarize: (u: UnderstandResult) => string;
  readProject?: (o: { root: string; dockerfile?: string }) => Project;
  fast?: (i: FastInput, s: Settings) => Promise<FastResult>;
  thorough?: (o: ThoroughOptions) => Promise<ThoroughResult>;
  /** Digest lookup for pins written by quick --all --write. */ resolve?: (ref: string) => Promise<string | null>;
}

const USAGE = [
  'Usage:',
  '  cha quick [folder] [--dockerfile <path>] [--write] [--json]',
  '  cha quick [folder] --all [--write]   (line fixes only, in every Dockerfile)',
  '  cha deep [folder] [--dockerfile <path>] [--no-distroless] [--try-all] [--dhi] [--env-file <file>] [--health <path>] [--context <file>] [--json]',
].join('\n');

const BOOL_FLAGS = new Set(['write', 'json', 'all', 'no-distroless', 'try-all', 'dhi']);

function flags(args: string[]) {
  const pos: string[] = [], f: Record<string, string | true> = {};
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith('--')) { pos.push(args[i]); continue; }
    const k = args[i].slice(2);
    f[k] = args[i + 1] && !args[i + 1].startsWith('--') && !BOOL_FLAGS.has(k) ? args[++i] : true;
  }
  return { pos, f };
}

/** Quick looks for .dockerignore and project files next to the Dockerfile, not at the folder CHA was pointed at. */
const where = (root: string, dockerfilePath?: string) =>
  dockerfilePath ? { root: path.dirname(dockerfilePath), dockerfileName: path.basename(dockerfilePath) } : { root };

export function formatFast(r: FastResult): string {
  const s = `Score: ${score(r.changes)}/100`;
  const run = `\n\nRun it with these settings:\n${runtimeSnippet(r.proposed, quickRuntimeOpts(r))}`;
  if (r.changes.length === 0) return `${s}\nNo changes: this Dockerfile already follows CHA's rules.${run}`;
  // Only suggestions: the Dockerfile itself stays as it is.
  const lines = r.changes.some(c => c.applied) ? [r.proposed.trimEnd(), '', 'Changes (rule-based, not built or tested):']
    : [`No automatic changes; ${r.changes.length} ${r.changes.length === 1 ? 'thing needs' : 'things need'} your decision:`];
  lines.push(s);
  for (const c of r.changes) lines.push(c.applied ? `  + ${c.title} — ${c.reason}` : `  ? ${c.title} (suggested, not applied) — ${c.reason}`);
  for (const [name, content] of Object.entries(r.extraFiles)) lines.push('', `New file ${name}:`, content.trimEnd());
  return lines.join('\n') + run;
}

/** A FROM line whose image name is empty or has control characters: Quick would only pass it through. */
function badFrom(p: Project): string | null {
  for (const s of p.dockerfile.stages) if (!s.base || /[\u0000-\u001f\u007f]/.test(s.base)) return `line ${s.instructions[0].line + 1}: FROM has no usable image name`;
  return null;
}

const count = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/** quick --all: the line fixes of every Dockerfile; with write, applies them (pins looked up, one lookup per image). Structural changes stay per-file. */
async function quickAll(root: string, write: boolean, io: IO, deps: Deps): Promise<number> {
  const cache = new Map<string, Promise<string | null>>();
  const lookup = deps.resolve ?? ((ref: string) => resolveDigest(ref));
  const resolve = (ref: string) => { if (!cache.has(ref)) cache.set(ref, lookup(ref)); return cache.get(ref)!; };
  const out: string[] = [];
  let errored = false;
  const folders: string[] = [];
  const files = findDockerfiles(root, 4, folders);
  for (const f of folders) { errored = true; out.push(`${f}: is a folder, not a Dockerfile; rename it or put the Dockerfile inside it under another name`); }
  for (const file of files) {
    try {
      const p = (deps.readProject ?? readProject)({ root, dockerfile: file });
      const bad = badFrom(p);
      if (bad) throw new Error(bad);
      const input = { ...where(root, p.dockerfilePath), dockerfileText: p.dockerfileText, dockerfile: p.dockerfile, profile: p.profile, user: p.user };
      const fixes = lineFixes(input);
      const left = (await fast(input, { preferDistroless: false, quick: true }, async () => null)).changes.filter(c => c.applied && !c.fix).length;
      let done = fixes;
      const failed: string[] = [];
      if (write && fixes.length) {
        done = await resolveLineFixes(fixes, resolve);
        for (const ref of new Set(fixes.map(c => c.fix!.lookup).filter((r): r is string => !!r))) if (!await resolve(ref)) failed.push(ref);
        if (done.length) fs.writeFileSync(path.join(root, file), applyLineFixes(p.dockerfileText, done));
      }
      out.push(`${file}: ${fixes.length ? `${write ? 'applied' : 'would apply'} ${count(done.length, 'line fix', 'line fixes')}` : 'no line fixes'}`);
      for (const c of done) out.push(`  + ${c.title}`);
      for (const ref of failed) out.push(`  ! could not look up ${ref}; its digest pin was not written`);
      if (left) out.push(`  ${count(left, 'structural change')} left: review them with cha quick ${root} --dockerfile ${file}`);
    } catch (e) { errored = true; out.push(`${file}: ${e instanceof Error ? e.message : String(e)}`); }
  }
  io.out(out.length ? out.join('\n') : 'No Dockerfile found in this folder.');
  return errored ? 1 : 0;
}

const DEFAULT_DEPS: Deps = { understand, summarize: summarizeUnderstand, readProject, fast, thorough };

export async function main(argv: string[], io: IO, deps: Deps = DEFAULT_DEPS, signal?: AbortSignal): Promise<number> {
  const [cmd, ...rest] = argv;
  const { pos, f } = flags(rest);
  // Absolute: a Deep run stores its Dockerfile's path, and VS Code matches the run to the file by it.
  const root = path.resolve(pos[0] ?? '.');
  const dockerfile = typeof f.dockerfile === 'string' ? f.dockerfile : undefined;
  try {
    if (cmd === 'quick' && f.all) return await quickAll(root, !!f.write, io, deps);
    if (cmd === 'quick') {
      const p = (deps.readProject ?? readProject)({ root, dockerfile });
      const bad = badFrom(p);
      if (bad) throw new Error(`${path.basename(p.dockerfilePath)}: ${bad}`);
      const r = await (deps.fast ?? fast)({ ...where(root, p.dockerfilePath), dockerfileText: p.dockerfileText, dockerfile: p.dockerfile, profile: p.profile, user: p.user }, { preferDistroless: false, quick: true });
      if (f.write) {
        const dir = path.join(root, '.cha', 'suggest');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'Dockerfile.proposed'), r.proposed);
        for (const [name, content] of Object.entries(r.extraFiles)) fs.writeFileSync(path.join(dir, name), content);
      }
      io.out(f.json ? JSON.stringify(r, null, 2) : formatFast(r) + (f.write ? `\n\nSaved to ${path.join(root, '.cha', 'suggest')} (your Dockerfile was not changed).` : ''));
      return 0;
    }
    if (cmd === 'deep') {
      const str = (k: string) => (typeof f[k] === 'string' ? (f[k] as string) : undefined);
      const file = str('context');
      const context = file ? validateContext(JSON.parse(fs.readFileSync(file, 'utf8')), file) : undefined;
      // A step can take minutes (a cold build, a scan): say every 30 s that it is still going.
      let stepStart: number | undefined;
      const tick = setInterval(() => {
        if (stepStart === undefined) return;
        const s = Math.floor((Date.now() - stepStart) / 1000);
        io.err(`… still working (${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')})`);
      }, 30_000);
      let r: ThoroughResult;
      try {
        r = await (deps.thorough ?? thorough)({ root, dockerfile, envFile: str('env-file'), healthPath: str('health'), context, signal,
          progress: (m, at) => { stepStart = Date.now(); io.err(at?.total ? `[${at.step}/${at.total}] ${m}` : m); },
          settings: { preferDistroless: !f['no-distroless'], tryAll: !!f['try-all'], dhi: !!f.dhi } });
      } finally { clearInterval(tick); }
      if (f.json) { io.out(JSON.stringify(r, null, 2)); return 0; }
      io.out(summarizeThorough(r));
      return 0;
    }
    io.err(USAGE);
    return 1;
  } catch (e) {
    io.err(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

if (require.main === module) {
  // Ctrl+C stops the run and still removes the images and containers it made; a second Ctrl+C quits at once.
  const ac = new AbortController();
  process.once('SIGINT', () => { console.error('Cancelling: removing what CHA built…'); ac.abort(); process.once('SIGINT', () => process.exit(130)); });
  main(process.argv.slice(2), { out: s => console.log(s), err: s => console.error(s) }, DEFAULT_DEPS, ac.signal)
    .then(code => { process.exitCode = code; });
}
