import fs from 'node:fs';
import path from 'node:path';
import type { Runner } from './docker/run';
import { load, runFolder, DecisionRecord } from './decisions';

export interface CleanupPlan { images: { ref: string; bytes: number; why: string }[]; runs: { dir: string; bytes: number }[]; totalBytes: number }
/** `marked`: the run's report.json carries this version's cleanup marker. */
export interface CleanupRun { dir: string; dockerfile: string; when: string; winnerImage?: string; bytes: number; marked?: boolean }

/** Written into every new run's report.json. The automatic cleanup touches only runs that carry it, so older runs (and their images) stay. */
export const CLEANUP_V = 1;
const OURS = /^cha-(candidate|original):/;
const KEEP_RUNS = 5;

/**
 * What to remove: only cha-candidate/cha-original images some run created, never the latest run's image of any Dockerfile,
 * nor anything in `accepted` or `keep`; run folders past the 5 newest per Dockerfile. `auto` (the cleanup after a Deep run): marked runs only.
 */
export function planCleanup(input: { runs: CleanupRun[]; images: { ref: string; bytes: number }[]; accepted: string[]; keep: string[]; scope?: string /* dockerfile */; auto?: boolean }): CleanupPlan {
  const safe = new Set([...input.accepted, ...input.keep]);
  const byDf = new Map<string, CleanupRun[]>();
  for (const r of input.runs) byDf.set(r.dockerfile, [...(byDf.get(r.dockerfile) ?? []), r]);
  for (const g of byDf.values()) {
    g.sort((a, b) => b.when.localeCompare(a.when));
    if (g[0].winnerImage) safe.add(g[0].winnerImage);
  }
  const sizes = new Map(input.images.map(i => [i.ref, i.bytes]));
  const plan: CleanupPlan = { images: [], runs: [], totalBytes: 0 };
  for (const [df, g] of byDf) {
    if (input.scope !== undefined && df !== input.scope) continue;
    g.forEach((r, i) => {
      if (input.auto && !r.marked) return;
      const ref = r.winnerImage;
      if (ref && OURS.test(ref) && !safe.has(ref) && sizes.has(ref) && !plan.images.some(x => x.ref === ref))
        plan.images.push({ ref, bytes: sizes.get(ref)!, why: `an older Deep run of ${df}` });
      if (i >= KEEP_RUNS && !safe.has(r.dir)) plan.runs.push({ dir: r.dir, bytes: r.bytes });
    });
  }
  plan.totalBytes = [...plan.images, ...plan.runs].reduce((n, x) => n + x.bytes, 0);
  return plan;
}

const runsDir = (root: string) => path.join(root, '.cha', 'runs');
export const mb = (bytes: number) => Math.round(bytes / 1e6);

/** `docker image ls` sizes ("332MB", "1.24GB"; decimal units). */
function parseSize(s: string): number {
  const m = /^([\d.]+)\s*([kMGT]?)B$/i.exec(s.trim());
  return m ? Math.round(parseFloat(m[1]) * 1000 ** ' KMGT'.indexOf(m[2].toUpperCase() || ' ')) : 0;
}

function folderBytes(dir: string): number {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    try { n += e.isDirectory() ? folderBytes(p) : fs.statSync(p).size; } catch { /* gone meanwhile */ }
  }
  return n;
}

/** The plan's input from disk and Docker. A decisions file that cannot be read (bad name or body) is skipped and logged. */
export async function gatherCleanup(root: string, runner: Runner, log: (line: string) => void): Promise<{ runs: CleanupRun[]; images: { ref: string; bytes: number }[]; accepted: string[] }> {
  const runs: CleanupRun[] = [];
  let ids: string[] = [];
  try { ids = fs.readdirSync(runsDir(root)); } catch { /* no runs yet */ }
  for (const id of ids) {
    const dir = path.join(runsDir(root), id);
    let j: any;
    try { j = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8')); } catch { continue; }   // no report: its Dockerfile is unknown, so it stays
    if (typeof j.understand?.dockerfilePath !== 'string') continue;
    runs.push({ dir, dockerfile: path.relative(root, j.understand.dockerfilePath).split(path.sep).join('/'), when: id, winnerImage: j.winner?.image, bytes: folderBytes(dir), marked: j.cleanupV === CLEANUP_V });
  }
  const accepted: string[] = [];
  let records: string[] = [];
  try { records = fs.readdirSync(path.join(root, '.cha', 'decisions')).filter(f => f.endsWith('.json')); } catch { /* no decisions yet */ }
  for (const f of records) {
    let deep: DecisionRecord['deep'];
    // Unverified on purpose: here a record only keeps images, so one CHA did not write (or wrote before records were signed) still protects.
    try { deep = load(root, decodeURIComponent(f.slice(0, -'.json'.length)), { unverified: true })?.deep; }
    catch (e) { log(`CHA cleanup: skipped .cha/decisions/${f}: ${e instanceof Error ? e.message : String(e)}`); continue; }
    if (deep?.decision !== 'accepted') continue;
    const dir = runFolder(root, deep.run);
    if (!dir) { log(`CHA cleanup: skipped .cha/decisions/${f}: its run "${deep.run}" is not a folder in .cha/runs.`); continue; }
    const r = runs.find(x => path.resolve(x.dir) === dir);
    accepted.push(r?.dir ?? dir, ...(r?.winnerImage ? [r.winnerImage] : []));
  }
  const ls = await runner('docker', ['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}\t{{.Size}}'], { timeoutMs: 60_000 });
  const images = ls.code !== 0 ? [] : ls.stdout.split('\n').filter(l => l.trim()).map(l => { const [ref, size = ''] = l.trim().split('\t'); return { ref, bytes: parseSize(size) }; });
  return { runs, images, accepted };
}

/** `docker image rm` (never forced); an image Docker refuses (say a container uses it) is logged and kept. Folders only inside .cha/runs. */
export async function removeCleanup(root: string, plan: CleanupPlan, runner: Runner, log: (line: string) => void): Promise<void> {
  for (const i of plan.images) {
    if (!OURS.test(i.ref)) { log(`CHA cleanup: kept ${i.ref}, CHA did not make it.`); continue; }
    const r = await runner('docker', ['image', 'rm', i.ref], { timeoutMs: 60_000 });
    log(r.code === 0 ? `CHA cleanup: removed ${i.ref} (${mb(i.bytes)} MB).` : `CHA cleanup: Docker kept ${i.ref}: ${(r.stderr || r.stdout).trim()}`);
  }
  for (const d of plan.runs) {
    if (path.dirname(path.resolve(d.dir)) !== path.resolve(runsDir(root))) { log(`CHA cleanup: kept ${d.dir}, it is not a CHA run folder.`); continue; }
    try { fs.rmSync(d.dir, { recursive: true, force: true }); log(`CHA cleanup: removed ${d.dir} (${mb(d.bytes)} MB).`); }
    catch (e) { log(`CHA cleanup: could not remove ${d.dir}: ${e instanceof Error ? e.message : String(e)}`); }
  }
}

/** After a Deep run: this Dockerfile's older marked runs. Never throws; every problem is logged. */
export async function autoCleanup(root: string, dockerfile: string, keep: string[], runner: Runner, log: (line: string) => void): Promise<void> {
  try {
    const plan = planCleanup({ ...await gatherCleanup(root, runner, log), keep, scope: dockerfile, auto: true });
    await removeCleanup(root, plan, runner, log);
  } catch (e) { log(`CHA cleanup stopped: ${e instanceof Error ? e.message : String(e)}`); }
}
