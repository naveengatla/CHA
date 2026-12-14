import fs from 'node:fs';
import path from 'node:path';
import { fast, Change, Settings } from './fast';
import { score } from './fast/score';
import { changeKey, stageRole } from './fast/lines';
import { resolveDigest } from './fast/versions';
import { parseDockerfile, textHash } from './understand/dockerfile';
import { readProject, fastInput } from './understand';
import { keepUser, rootOwnedApp } from './thorough';
import { runProof, sign } from './runproof';

export type Decision = 'accepted' | 'rejected';
export type Recipe = 'slim-runtime' | 'same-base-patched' | 'newest-go' | 'check-it' | 'whole';
/** `<project>/.cha/decisions/<dockerfile>.json`: the Dockerfile is always `original` plus the accepted changes. */
export interface DecisionRecord {
  dockerfile: string; original: string; /** textHash of the text CHA last wrote. */ written: string;
  pins: Record<string, string>; changes: Record<string, Decision>;
  /** Extra files CHA wrote next to the Dockerfile (name → textHash). */ extra: Record<string, string>;
  deep?: { run: string; recipe: Recipe; decision: Decision; parts: Record<string, Decision>; verified: boolean; /** runSig when decided: a run changed since (or one with no sig) is never used. */ sig?: string };
  /** A newer Deep run rejected while `deep` stays accepted: the file keeps the accepted run. */ deepRejected?: string;
  /** Keys whose change the developer's own version (adoptCurrent) already contains: rows "now part of your file". */ adopted?: string[];
  /** The last title seen for each key, for rows fast() no longer lists. */ titles?: Record<string, string>;
}
/** `applied`: CHA can apply it (else a suggestion: "Done by me" / "Not for us"). `partOfFile`: accepted, then made part of the developer's own version. */
export interface Item { key: string; title: string; reason: string; applied: boolean; decision?: Decision; partOfFile?: boolean; deepPart?: boolean;
  /** The Deep row of a run CHA cannot confirm it made: Accept shows the diff first. */ unproven?: boolean;
  /** The Deep row's run id: its Accept / Reject passes it back, so a decision never lands on another run. */ run?: string }
export interface Status { items: Item[]; undecided: number; green: boolean; notVerified: boolean; olderDeep: boolean; /** Quick's 0-100 score of the file shown. */ score?: number }

type Resolve = (ref: string) => Promise<string | null>;
let lookup: Resolve = ref => resolveDigest(ref);
/** Test hook: the registry lookup used once, when the record is created. Every rebuild after that uses the stored pins only. */
export function setResolver(r: Resolve): void { lookup = r; }

const QUICK: Settings = { preferDistroless: false, quick: true };
/** fast() settings that rebuild each rule-built Deep winner (newest-go also swaps in the winner's Go bases). */
const RECIPES: Record<Exclude<Recipe, 'whole'>, Settings> = {
  'slim-runtime': { preferDistroless: false }, 'newest-go': { preferDistroless: false }, 'same-base-patched': { preferDistroless: false, inPlace: true }, 'check-it': QUICK,
};
const WHOLE = 'This recommendation can only be taken or left as a whole.';
const IGNORE = '.dockerignore';
const offline: Resolve = async () => null;

/** `dockerfile` is relative to `root`. The file name encodes the exact path, so `a/b` and `a__b` never share a record. */
export function recordPath(root: string, dockerfile: string): string {
  const rel = dockerfile.replace(/\\/g, '/');
  if (path.isAbsolute(dockerfile) || rel.startsWith('/') || rel.includes(':') || rel.split('/').includes('..'))
    throw new Error(`CHA keeps decisions only for a Dockerfile inside the project, given relative to it (got "${dockerfile}").`);
  return path.join(root, '.cha', 'decisions', encodeURIComponent(rel) + '.json');
}

let log = (line: string) => console.error(line);
/** Where CHA says it ignored a record (the extension's Output panel). */
export function setLog(fn: (line: string) => void): void { log = fn; }
const ignoredLogged = new Set<string>();

/** A record's signature: the record as saved (JSON round trip), without its own `sig`, under this computer's key. */
const recordSig = (rec: object) => { const { sig: _, ...rest } = JSON.parse(JSON.stringify(rec)); return sign(['decisions', rest]); };

/**
 * Undefined when there is no record yet, and for a record CHA on this computer did not write (unsigned or a bad signature, say one
 * committed to the repo): the next decision starts fresh from the file as it is, never from that record. An unreadable record throws.
 * `unverified`: read it anyway (cleanup only uses it to keep images).
 */
export function load(root: string, dockerfile: string, opts: { unverified?: boolean } = {}): DecisionRecord | undefined {
  const f = recordPath(root, dockerfile);
  let text: string;
  try { text = fs.readFileSync(f, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e; }
  const { sig, ...rec } = JSON.parse(text);
  if (opts.unverified) return rec;
  let ok = false;
  try { ok = typeof sig === 'string' && sig === recordSig(rec); } catch { /* no key: not confirmed */ }
  if (!ok) {
    if (!ignoredLogged.has(f)) { ignoredLogged.add(f); log(`CHA ignored a decisions record it did not write: ${f}`); }
    return undefined;
  }
  return rec;
}

export function save(root: string, rec: DecisionRecord): void {
  const f = recordPath(root, rec.dockerfile);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const { sig: _, ...plain } = rec as DecisionRecord & { sig?: string };
  fs.writeFileSync(f, JSON.stringify({ ...plain, sig: recordSig(plain) }, null, 2) + '\n');
  ignoredLogged.delete(f);
}

/**
 * "Use my version": the developer's text becomes `original`. An accepted change fast() still proposes is not in that text (the developer
 * removed it), so its decision is dropped and it is undecided again; one fast() no longer proposes is in the file ("now part of your file").
 * Rejected keys stay rejected. A Deep acceptance is now part of the file. Offline: stored pins only.
 */
export async function adoptCurrent(root: string, rec: DecisionRecord, currentText: string): Promise<DecisionRecord> {
  const r = await runFast(root, rec.dockerfile, currentText, { ...QUICK, pins: { ...rec.pins, ...pinsIn(currentText) } });
  const changes = { ...rec.changes }, adopted: string[] = [];
  for (const k of new Set([...Object.keys(changes).filter(k => changes[k] === 'accepted'), ...(rec.adopted ?? [])])) {
    if (r.changes.some(c => c.key === k && c.applied)) { if (changes[k] === 'accepted') delete changes[k]; }
    else adopted.push(k);
  }
  // A .dockerignore CHA wrote, still unchanged, is part of the developer's version too: it stays until its row is rejected.
  const ignore = path.join(root, path.dirname(rec.dockerfile), IGNORE), st = parseDockerfile(currentText).stages;
  if (rec.extra[IGNORE] && fs.existsSync(ignore) && textHash(fs.readFileSync(ignore, 'utf8')) === rec.extra[IGNORE]) {
    const k = changeKey('dockerignore', stageRole(st, st[st.length - 1]));
    changes[k] = 'accepted';
    if (!adopted.includes(k)) adopted.push(k);
  }
  return { ...rec, original: currentText, written: textHash(currentText), deep: undefined, deepRejected: undefined, changes, adopted };
}

interface Winner { name: string; proposed: string; changes: Change[]; extraFiles?: Record<string, string>; recipe?: Recipe; keys?: string[] }
interface Run { id: string; text: string; winner: Winner | null; owner?: { mustRunAsRoot?: boolean }; writable?: string[]; user: string; /** Signed by CHA on this computer. */ proven: boolean }
const UNPROVEN = 'CHA cannot confirm it made this Deep run (an older CHA, or a report someone added to the project). Look at its diff before you accept it.';
/** What CHA rebuilds from a run, signed with this computer's key when it is decided: a change to any of it afterwards is caught. */
const runSig = (r: Run) => sign(['accepted-run', r.id, r.text, r.winner, r.owner ?? null, r.writable ?? null, r.user]);

/** A run's folder, only when `id` names a folder directly inside `.cha/runs` (a record is a file anyone can edit or commit). */
export function runFolder(root: string, id: string): string | undefined {
  const runs = path.resolve(root, '.cha', 'runs'), dir = path.resolve(runs, id);
  return path.dirname(dir) === runs ? dir : undefined;
}

/**
 * Runs read from report.json (2-6 MB each), by file, while its size and mtime stay the same: the sidebar reads the same runs on every
 * refresh. The cached run is the one parsed and checked then; a changed file is read and checked again.
 */
const parsed = new Map<string, { stamp: string; run: (Run & { dockerfilePath: string }) | undefined }>();
const PARSED_MAX = 30;

function readRun(root: string, id: string, dockerfile?: string): Run | undefined {
  const dir = runFolder(root, id);
  if (!dir) return undefined;
  const file = path.join(dir, 'report.json');
  let stamp: string;
  try { const s = fs.statSync(file, { bigint: true }); stamp = `${s.size}:${s.mtimeNs}`; } catch { return undefined; }   // no report (cancelled run)
  let hit = parsed.get(file);
  if (hit?.stamp !== stamp) {
    let run: (Run & { dockerfilePath: string }) | undefined, definite = true;
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      let proven = false;
      // A key that cannot be read right now gives no verdict: the run shows as unconfirmed this time and is checked again next time.
      try { proven = typeof j.proof === 'string' && j.proof === runProof(id, j); } catch { definite = false; }
      run = { id, dockerfilePath: String(j.understand.dockerfilePath), text: j.understand.dockerfileText ?? '', winner: j.winner ?? null, owner: j.owner, writable: j.writable, user: j.understand.image?.user ?? 'root', proven };
    } catch { /* unreadable: no run */ }
    hit = { stamp, run };
    parsed.delete(file);
    if (definite) parsed.set(file, hit);
    if (parsed.size > PARSED_MAX) parsed.delete(parsed.keys().next().value!);
  }
  const r = hit.run;
  if (!r || (dockerfile && path.relative(root, r.dockerfilePath).split(path.sep).join('/') !== dockerfile.replace(/\\/g, '/'))) return undefined;   // another Dockerfile's
  return r;
}

/** The accepted Deep run, checked on every rebuild: undefined when its folder is gone, or it is not exactly the run that was accepted. */
function acceptedRun(root: string, rec: DecisionRecord): Run | undefined {
  const r = readRun(root, rec.deep!.run);
  try { return r?.winner && rec.deep!.sig && runSig(r) === rec.deep!.sig ? r : undefined; } catch { return undefined; }
}

/** The latest Deep run of this Dockerfile (run ids are timestamps). */
function latestRun(root: string, dockerfile: string): Run | undefined {
  let ids: string[];
  try { ids = fs.readdirSync(path.join(root, '.cha', 'runs')).sort().reverse(); } catch { return undefined; }
  for (const id of ids) {
    // The run's small understand.json names its Dockerfile: another Dockerfile's report is never parsed. Without one, report.json decides.
    let other = false;
    try { const d = JSON.parse(fs.readFileSync(path.join(root, '.cha', 'runs', id, 'understand.json'), 'utf8')).dockerfile; other = typeof d === 'string' && d !== dockerfile.replace(/\\/g, '/'); } catch { /* no summary */ }
    const r = other ? undefined : readRun(root, id, dockerfile);
    if (r) return r;
  }
  return undefined;
}

/** Digests already in a text's FROM lines, so a rebuild of it keeps them without a lookup. */
function pinsIn(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of parseDockerfile(text).stages) if (!s.fromStage && s.base.includes('@')) { const [ref, d] = s.base.split('@'); out[ref] = d; }
  return out;
}

async function runFast(root: string, dockerfile: string, text: string, settings: Settings, resolve: Resolve = offline) {
  return fast(fastInput(readProject({ root, dockerfile, text })), settings, resolve);
}

/** The accepted Deep recommendation: the winner as tested, or (a part rejected) its recipe rebuilt on `original` without that part. */
async function deepText(root: string, dockerfile: string, rec: DecisionRecord, run: Run): Promise<string> {
  const { recipe, parts } = rec.deep!, w = run.winner!;
  if (recipe === 'whole' || !Object.values(parts).includes('rejected')) return w.proposed;
  // A run made on original plus Quick: the accepted Quick changes were in its text, so the rebuild on original takes them too.
  const keys = w.keys ?? [], onQuick = textHash(run.text) !== textHash(rec.original);
  const r = await runFast(root, dockerfile, rec.original, { ...RECIPES[recipe], decide: k => parts[k] !== 'rejected' && (keys.includes(k) || (onQuick && rec.changes[k] === 'accepted')), pins: { ...rec.pins, ...pinsIn(w.proposed) } });
  let t = r.proposed;
  if (recipe === 'newest-go' && parts['go-toolchain'] !== 'rejected') {
    const want = parseDockerfile(w.proposed).stages.filter(s => !s.fromStage && /^golang:1-/.test(s.base)).map(s => s.base);
    const lines = t.split('\n');
    parseDockerfile(t).stages.filter(s => !s.fromStage && /^golang:1\.\d+/.test(s.baseResolved))
      .forEach((s, n) => { if (want[n]) lines[s.instructions[0].line] = lines[s.instructions[0].line].replace(s.base, want[n]); });
    t = lines.join('\n');
  }
  // Deep's own adjustments, as thorough() made them: the owner's root setting, then the app files owned by root.
  if (run.owner?.mustRunAsRoot) t = keepUser(t, /^(root|0)(:|$)/.test(run.user) || run.user === '' ? '0' : run.user);
  const a = run.writable ? rootOwnedApp(t, run.writable) : null;
  return a && a !== 'no-shell' ? a.proposed : t;
}

/** The file for this record (Quick's accepted changes on the original, or on Deep's accepted text) and every row. */
async function view(root: string, dockerfile: string, rec: DecisionRecord | undefined, currentText: string) {
  const accepted = rec?.deep?.decision === 'accepted' ? acceptedRun(root, rec) : undefined;
  if (rec?.deep?.decision === 'accepted' && !accepted) throw new Error(readRun(root, rec.deep.run)?.winner
    ? `The Deep run ${rec.deep.run} changed after you accepted it, or CHA cannot confirm it is the run you accepted, so CHA will not use it. Reject it or run Deep harden again.`
    : `The Deep run ${rec.deep.run} is gone, so CHA cannot rebuild its recommendation. Reject it or run Deep harden again.`);
  const base = accepted ? await deepText(root, dockerfile, rec!, accepted) : rec?.original ?? currentText;
  // While Deep is accepted in parts, each part is the one decision for its change: Quick rows on top with the same rule are hidden (and not applied).
  const partKeys = accepted && rec!.deep!.recipe !== 'whole' ? accepted.winner!.keys ?? [] : [];
  const hidden = (k: string) => partKeys.some(p => ruleOf(p) === ruleOf(k));
  const pins = { ...rec?.pins, ...pinsIn(base) }, asked = new Set<string>();
  const r = await runFast(root, dockerfile, base, { ...QUICK, pins, decide: k => { asked.add(k); return !hidden(k) && rec?.changes[k] === 'accepted'; } });
  const all = await runFast(root, dockerfile, base, { ...QUICK, pins });
  // Nothing applied: the base exactly (fast() would still add its header).
  const text = r.changes.some(c => c.applied) ? r.proposed : base;

  const has = (cs: Change[], k: string, applied = false) => cs.some(c => c.key === k && (!applied || c.applied));
  // A change CHA can apply: applied when everything is accepted, or asked about on a path only these decisions take (in place after a rejected split).
  const can = (k: string) => has(all.changes, k, true) || has(r.changes, k, true) || (asked.has(k) && !has(all.changes, k));
  const items: Item[] = [];
  for (const c of r.changes) {
    if (hidden(c.key!) || items.some(i => i.key === c.key)) continue;
    const d = rec?.changes[c.key!];
    // Shown as the file has it: an accepted change CHA can apply but did not (held back by an undecided one) is still open.
    items.push({ key: c.key!, title: c.title, reason: c.reason, applied: can(c.key!), decision: d === 'accepted' && can(c.key!) && !has(r.changes, c.key!, true) ? undefined : d });
  }

  // .dockerignore: Deep's own file while Deep is accepted (its part decides, or the row on top when Deep is whole), else Quick's row.
  const st = parseDockerfile(base).stages, ignoreKey = changeKey('dockerignore', stageRole(st, st[st.length - 1]));
  const ignorePath = path.join(root, path.dirname(dockerfile), IGNORE), exists = fs.existsSync(ignorePath);
  const mine = !!rec?.extra[IGNORE] && exists, edited = mine && textHash(fs.readFileSync(ignorePath, 'utf8')) !== rec!.extra[IGNORE];
  const deepIgnore = accepted?.winner!.extraFiles?.[IGNORE], partKey = partKeys.find(k => ruleOf(k) === 'dockerignore');
  // Undecided on this text: a decision made on the other text (original or Deep's) still counts.
  const quickDecision = rec?.changes[ignoreKey] ?? (Object.entries(rec?.changes ?? {}).some(([k, d]) => ruleOf(k) === 'dockerignore' && d === 'accepted') ? 'accepted' : undefined);
  const want = partKey ? !!deepIgnore && rec!.deep!.parts[partKey] !== 'rejected' : quickDecision === undefined ? !!deepIgnore : quickDecision === 'accepted';
  // A .dockerignore CHA wrote: fast() no longer proposes it (the file exists), so its row comes from the record.
  if (mine && !hidden(ignoreKey) && !items.some(i => i.key === ignoreKey)) {
    const part = !accepted && !!rec!.adopted?.includes(ignoreKey);
    items.push({ key: ignoreKey, title: 'Add a .dockerignore', applied: true, decision: want ? 'accepted' : 'rejected', ...(part ? { partOfFile: true } : {}),
      reason: !want && edited ? 'You changed .dockerignore since CHA wrote it, so CHA left it. Delete it yourself if you do not want it.'
        : part ? 'Now part of your file.' : 'Keeps .git, .env files, keys and local build output out of the build context and the image.' });
  }
  // Changes the developer's own version already contains (adoptCurrent).
  if (rec && !accepted) for (const k of rec.adopted ?? [])
    if (k !== ignoreKey && !items.some(i => i.key === k))
      items.push({ key: k, title: rec.titles?.[k] ?? k, reason: 'Now part of your file.', applied: false, decision: rec.changes[k], partOfFile: true });

  // Deep: the latest run counts when it ran on this file (as it is, or its original); an older run is only flagged.
  const latest = latestRun(root, dockerfile);
  const latestIsDeep = !!latest && rec?.deep?.run === latest.id;
  const matches = !!latest?.winner && (latestIsDeep || [currentText, rec?.original].some(t => t !== undefined && textHash(t) === textHash(latest.text)));
  const olderDeep = !!latest?.winner && !matches;
  // An accepted earlier run the latest run's row does not stand for (that run was rejected, or made on an older text): its own row, so it can be rejected.
  const earlier = !!accepted && !latestIsDeep && (!matches || rec!.deepRejected === latest!.id);
  if (earlier) items.unshift({ key: 'deep', run: accepted.id, title: `Keep Deep's earlier recommendation (${accepted.winner!.name})`, applied: true, decision: 'accepted',
    reason: `Accepted from an earlier Deep run${rec!.deepRejected === latest?.id ? '; you rejected the newer one' : ''}.${rec!.deep!.recipe === 'whole' ? ' ' + WHOLE : ''}` });
  else if (matches) {
    const whole = await recipeOf(root, dockerfile, latest!, rec) === 'whole';
    const proven = latest!.proven;
    items.unshift({ key: 'deep', run: latest!.id, title: proven ? `Use Deep's verified recommendation (${latest!.winner!.name})` : `Use Deep's recommendation (${latest!.winner!.name}): not confirmed as CHA's own run`, applied: true,
      decision: latestIsDeep ? rec!.deep!.decision : rec?.deepRejected === latest!.id ? 'rejected' : undefined,
      reason: `${proven ? 'Built, run next to the original and scanned.' : UNPROVEN}${whole ? ' ' + WHOLE : ''}`, ...(proven ? {} : { unproven: true }) });
  }
  if (accepted && rec!.deep!.recipe !== 'whole') for (const k of accepted.winner!.keys ?? []) {
    const c = accepted.winner!.changes.find(x => x.key === k);
    items.push({ key: k, title: c?.title ?? k, reason: c?.reason ?? '', applied: true, decision: rec!.deep!.parts[k] ?? 'accepted', deepPart: true });
  }
  return { text, items, olderDeep, latest, earlier, score: score(all.changes.filter(c => !(c.key && has(r.changes, c.key, true)))), ignore: { want, text: deepIgnore ?? r.extraFiles[IGNORE], exists, edited } };
}

/** The file with no Deep: original plus the accepted Quick changes (as view() builds it). */
async function quickText(root: string, dockerfile: string, rec: DecisionRecord): Promise<string> {
  const r = await runFast(root, dockerfile, rec.original, { ...QUICK, pins: { ...rec.pins, ...pinsIn(rec.original) }, decide: k => rec.changes[k] === 'accepted' });
  return r.changes.some(c => c.applied) ? r.proposed : rec.original;
}

/** A run made on a Deep text (an accepted run, or one with a part rejected) cannot be rebuilt on `original` in parts; one made on original plus Quick can. */
async function recipeOf(root: string, dockerfile: string, run: Run, rec?: DecisionRecord): Promise<Recipe> {
  const own = run.winner!.recipe ?? 'whole', h = textHash(run.text);
  return !rec || own === 'whole' || h === textHash(rec.original) || h === textHash(await quickText(root, dockerfile, rec)) ? own : 'whole';
}

/** A key's rule: the part before the stage role or subject. */
const ruleOf = (k: string) => k.split(/[@:]/)[0];

/** Titles of the rows seen, for rows fast() later stops listing. */
function remember(rec: DecisionRecord, items: Item[]) {
  for (const i of items) if (!i.partOfFile && !i.deepPart && i.key !== 'deep') (rec.titles ??= {})[i.key] = i.title;
}

const summary = (v: Awaited<ReturnType<typeof view>>, rec?: DecisionRecord): Status => {
  const undecided = v.items.filter(i => !i.decision && !i.partOfFile).length;
  return { items: v.items, undecided, green: undecided === 0, notVerified: rec?.deep?.decision === 'accepted' && !rec.deep.verified, olderDeep: v.olderDeep, score: v.score };
};

/** Every row for the sidebar. Never uses the network: digests come from the record. */
export async function status(root: string, dockerfile: string, currentText: string): Promise<Status> {
  const rec = load(root, dockerfile);
  return summary(await view(root, dockerfile, rec, currentText), rec);
}

/**
 * Records one decision and rebuilds the file from `original` plus the accepted changes. The caller writes `text` and the extra files and
 * saves `record`. `{ mismatch: true }`: the file was edited since CHA wrote it (ask, then adoptCurrent). `extraWrites`/`extraDeletes` are
 * relative to the Dockerfile's folder. `keys` decides exactly those changes; `all` decides every undecided Quick row (Deep is decided on its own).
 */
export async function decideAndRebuild(root: string, dockerfile: string, currentText: string,
  change: { key: string; decision: Decision } | { keys: string[]; decision: Decision } | { all: Decision } | { deep: Decision; /** The run the developer looked at (its row or its diff): refused when the row now stands for another run. */ run?: string;
    /** The developer saw that run's diff (needed to accept a run CHA cannot confirm; counts only with `run`). */ shown?: boolean } | { deepPart: string; decision: Decision },
): Promise<{ text: string; extraWrites: Record<string, string>; extraDeletes: string[]; record: DecisionRecord } | { mismatch: true }> {
  const saved = load(root, dockerfile);
  if (saved && textHash(currentText) !== saved.written) return { mismatch: true };
  // The only lookup: digests for the record, once, when it is created.
  const rec: DecisionRecord = saved ? structuredClone(saved)
    : { dockerfile, original: currentText, written: textHash(currentText), pins: (await runFast(root, dockerfile, currentText, QUICK, lookup)).pins, changes: {}, extra: {} };

  if ('key' in change) rec.changes[change.key] = change.decision;
  // A proposal's Accept / Reject: exactly the changes its diff showed.
  else if ('keys' in change) for (const k of change.keys) rec.changes[k] = change.decision;
  else if ('deep' in change && change.deep === 'rejected' && rec.deep?.decision === 'accepted' && !acceptedRun(root, rec)) {
    // The accepted run's folder is gone (or changed): rejecting needs nothing from it (the file goes back to the original plus Quick's accepted changes).
    rec.deep.decision = 'rejected';
  } else if ('all' in change) {
    // Accepting a parent can show children: decide them too.
    for (let n = 0; n < 5; n++) {
      const seen = (await view(root, dockerfile, rec, currentText)).items;
      remember(rec, seen);
      const open = seen.filter(i => !i.decision && !i.partOfFile && !i.deepPart && i.key !== 'deep');
      if (!open.length) break;
      for (const i of open) rec.changes[i.key] = change.all;
    }
  } else if ('deep' in change) {
    const v = await view(root, dockerfile, rec, currentText);
    remember(rec, v.items);
    if (!v.items.some(i => i.key === 'deep')) throw new Error(v.olderDeep ? 'The last Deep run was made on an older version of this Dockerfile. Run Deep harden again.' : 'There is no Deep recommendation for this Dockerfile.');
    const run = v.latest!;
    // A newer run (say a report.json added since) must never take the decision the developer made on the run they looked at.
    if (change.run !== undefined && change.run !== (v.earlier ? rec.deep!.run : run.id))
      throw new Error('The Deep run you looked at is not the run this row stands for now (another run was added to the project). Nothing was written. Look at the Deep row again.');
    // The row stands for the accepted earlier run: Reject rejects it, Accept keeps it.
    if (v.earlier) { if (change.deep === 'rejected') rec.deep!.decision = 'rejected'; }
    // Rejecting a newer run leaves the accepted one (and the file) as they are; accepting it replaces the accepted one.
    else if (change.deep === 'rejected' && rec.deep?.decision === 'accepted' && rec.deep.run !== run.id) rec.deepRejected = run.id;
    else {
      if (change.deep === 'accepted' && !run.proven && !(change.shown && change.run === run.id)) throw new Error(UNPROVEN);
      rec.deep = { run: run.id, recipe: await recipeOf(root, dockerfile, run, rec), decision: change.deep, parts: rec.deep?.run === run.id ? rec.deep.parts : {}, verified: true, sig: runSig(run) };
      rec.deep.verified = !Object.values(rec.deep.parts).includes('rejected');
      delete rec.deepRejected;
    }
  } else {
    if (rec.deep?.decision !== 'accepted') throw new Error('Accept the Deep recommendation first.');
    if (rec.deep.recipe === 'whole') throw new Error(WHOLE);
    rec.deep.parts[change.deepPart] = change.decision;
    rec.deep.verified = !Object.values(rec.deep.parts).includes('rejected');
  }

  const v = await view(root, dockerfile, rec, currentText);
  remember(rec, v.items);
  const extraWrites: Record<string, string> = {}, extraDeletes: string[] = [];
  const g = v.ignore;
  // Written only where none exists; one CHA wrote and no longer wants goes only if unchanged (an edited one stays, and its row says so).
  if (g.want && !g.exists && g.text) { extraWrites[IGNORE] = g.text; rec.extra[IGNORE] = textHash(g.text); }
  else if (!g.want && rec.extra[IGNORE]) {
    if (!g.exists) delete rec.extra[IGNORE];
    else if (!g.edited) { extraDeletes.push(IGNORE); delete rec.extra[IGNORE]; }
  }
  rec.written = textHash(v.text);
  return { text: v.text, extraWrites, extraDeletes, record: rec };
}
