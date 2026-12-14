import fs from 'node:fs';
import path from 'node:path';
import { findDockerfiles, textHash } from './understand/dockerfile';
import { readProject, fastInput } from './understand';
import { fast } from './fast';
import { score } from './fast/score';
import { Profile, loadProfiles } from './knowledge/profiles';

/** What understand() saves per run, so the sidebar can show the last scan without rerunning it. */
export interface ScanSummary {
  dockerfile: string; when: string; sizeBytes: number; critical: number; high: number; user: string;
  /** Hash of the Dockerfile that was scanned (textHash). */ textHash?: string;
  /** Deep harden's recommendation: its numbers and the hash of its Dockerfile, so an accepted recommendation is recognised. */
  winner?: { name: string; sizeBytes: number; critical: number; high: number; user: string; textHash: string };
  /** Set by overview(): the Dockerfile on disk is the accepted recommendation, or has changed since the run. */ state?: 'accepted' | 'changed';
}
export interface DockerfileOverview {
  dockerfile: string; workload?: string; base?: string; user: string; fixes: string[]; /** 0-100, from the offline Quick harden result; absent on error. */ score?: number; lastScan?: ScanSummary; error?: string;
}

function lastScans(root: string): Map<string, ScanSummary> {
  const out = new Map<string, ScanSummary>();
  const runs = path.join(root, '.cha', 'runs');
  if (!fs.existsSync(runs)) return out;
  for (const id of fs.readdirSync(runs)) {
    try {
      const s: ScanSummary = JSON.parse(fs.readFileSync(path.join(runs, id, 'understand.json'), 'utf8'));
      const prev = out.get(s.dockerfile);
      if (!prev || s.when > prev.when) out.set(s.dockerfile, s);
    } catch { /* no summary in this run, or unreadable: skip it */ }
  }
  return out;
}

/**
 * Every Dockerfile in the repo at a glance: static read + offline Fast rules (no Docker, no network).
 * `fast: false`: no Quick run, so no `fixes` or `score` (the sidebar takes them from status()).
 */
export async function overview(root: string, profiles: Profile[] = loadProfiles(), o: { fast?: boolean } = {}): Promise<DockerfileOverview[]> {
  const scans = lastScans(root);
  const rows: DockerfileOverview[] = [];
  for (const dockerfile of findDockerfiles(root)) {
    const row: DockerfileOverview = { dockerfile, user: 'root', fixes: [], lastScan: scans.get(dockerfile) };
    try {
      const p = readProject({ root, dockerfile, profiles });
      const s = row.lastScan, h = textHash(p.dockerfileText);
      if (s?.winner && h === s.winner.textHash) row.lastScan = { ...s, ...s.winner, dockerfile: s.dockerfile, when: s.when, state: 'accepted' };
      else if (s?.textHash && h !== s.textHash) row.lastScan = { ...s, state: 'changed' };
      Object.assign(row, { workload: p.profile?.title, base: p.dockerfile.stages[p.dockerfile.stages.length - 1].baseResolved, user: p.user });
      if (o.fast === false) { rows.push(row); continue; }
      const r = await fast(fastInput(p), { preferDistroless: false, quick: true }, async () => null);
      Object.assign(row, { fixes: r.changes.filter(c => c.applied).map(c => c.title), score: score(r.changes) });
    } catch (e) { row.error = e instanceof Error ? e.message : String(e); }
    rows.push(row);
  }
  return rows;
}
