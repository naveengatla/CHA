import fs from 'node:fs';
import path from 'node:path';

export type Stance = 'aggressive' | 'standard' | 'patch-and-harden-only';

export interface Removable { name: string; reason: string; unsafeWhen?: string }

export interface RemovablePackage { name: string; reason: string; when?: 'no-healthcheck-uses' | 'owner-no-shell' }

export interface Profile {
  id: string;
  title: string;
  stance: Stance;
  /** excludeMarkers: any hit rules the profile out (a Web SDK is never a worker). */
  detect: { files?: string[]; baseImages?: string[]; markers?: string[]; excludeMarkers?: string[] };
  buildBase?: string;
  runtimeBases: { distroless?: string; slim?: string; /** Same runtime on Alpine (musl): where Alpine builds split to. */ alpine?: string; dhi?: string; dhiMl?: { pytorch: string; cuda: string } };
  /** Debian packages a slim runtime can drop (machine-readable; knownRemovable is the prose). */
  removablePackages?: RemovablePackage[];
  /** Runtime versions distroless ships for this workload (others fall back to slim). Absent = any. */
  distrolessVersions?: string[];
  /** Version CHA suggests when the project does not state one (major, or major.minor for minor-rule stacks). */
  defaultVersion?: string;
  /** Versions past end of support, with the date it ended. */
  endOfLife?: Record<string, string>;
  versionRule: 'major' | 'minor';
  alwaysKeep: string[];
  knownRemovable: Removable[];
  hardening: string[];
  notes?: string[];
}

/** What understanding found about the workload. `text` = manifest contents, lowercased. */
export interface WorkloadSignals { files: string[]; baseImages: string[]; text: string }

// Repo layout: packages/core/dist/knowledge → packages/core/knowledge/profiles.
// Bundled extension / MCP server (dist/ or mcp/ next to knowledge/): <ext>/knowledge/profiles.
export const DEFAULT_PROFILE_DIR = [path.join(__dirname, '..', '..', 'knowledge', 'profiles'), path.join(__dirname, '..', 'knowledge', 'profiles')]
  .find(d => fs.existsSync(d)) ?? path.join(__dirname, '..', '..', 'knowledge', 'profiles');

const STANCES: Stance[] = ['aggressive', 'standard', 'patch-and-harden-only'];
const isStrings = (x: unknown) => Array.isArray(x) && x.every(s => typeof s === 'string');

export function validateProfile(x: unknown, source: string): Profile {
  const p = x as Profile;
  const fail = (field: string) => { throw new Error(`${source}: invalid profile field "${field}"`); };
  if (!p || typeof p !== 'object') fail('(root)');
  if (typeof p.id !== 'string' || !/^[a-z0-9-]+$/.test(p.id)) fail('id');
  if (typeof p.title !== 'string') fail('title');
  if (!STANCES.includes(p.stance)) fail('stance');
  if (p.versionRule !== 'major' && p.versionRule !== 'minor') fail('versionRule');
  if (!p.detect || typeof p.detect !== 'object') fail('detect');
  for (const k of ['files', 'baseImages', 'markers', 'excludeMarkers'] as const) if (p.detect[k] !== undefined && !isStrings(p.detect[k])) fail(`detect.${k}`);
  if (!p.runtimeBases || typeof p.runtimeBases !== 'object') fail('runtimeBases');
  for (const k of ['alwaysKeep', 'hardening'] as const) if (!isStrings(p[k])) fail(k);
  if (p.distrolessVersions !== undefined && !isStrings(p.distrolessVersions)) fail('distrolessVersions');
  if (p.defaultVersion !== undefined && typeof p.defaultVersion !== 'string') fail('defaultVersion');
  if (p.endOfLife !== undefined && (typeof p.endOfLife !== 'object' || !Object.values(p.endOfLife).every(d => typeof d === 'string'))) fail('endOfLife');
  if (!Array.isArray(p.knownRemovable) || !p.knownRemovable.every(r => r && typeof r.name === 'string' && typeof r.reason === 'string')) fail('knownRemovable');
  const rb = p.runtimeBases, ml = rb.dhiMl;
  if (ml !== undefined && (!ml || typeof ml.pytorch !== 'string' || typeof ml.cuda !== 'string')) fail('runtimeBases.dhiMl');
  if (p.removablePackages !== undefined && (!Array.isArray(p.removablePackages) || !p.removablePackages.every(r => r && typeof r.name === 'string' && typeof r.reason === 'string'
    && (r.when === undefined || r.when === 'no-healthcheck-uses' || r.when === 'owner-no-shell')))) fail('removablePackages');
  return p;
}

export function loadProfiles(dir: string = DEFAULT_PROFILE_DIR): Profile[] {
  const seen = new Set<string>();
  return fs.readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'schema.json').sort().map(f => {
    const p = validateProfile(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), f);
    if (seen.has(p.id)) throw new Error(`${f}: duplicate profile id "${p.id}"`);
    seen.add(p.id);
    return p;
  });
}

/** Repository name without registry, namespace or tag: "docker.io/library/node:22-slim" → "node". */
export function repoName(image: string): string {
  const noDigest = image.toLowerCase().split('@')[0];
  const last = noDigest.split('/').pop() ?? '';
  return last.split(':')[0];
}

/**
 * Pick the profile for a workload, or null (unknown → refreshed + hardening only).
 * A patch-and-harden-only profile whose markers appear wins outright: when in doubt, change less.
 */
export function matchProfile(signals: WorkloadSignals, profiles: Profile[]): Profile | null {
  const haystack = [signals.text, ...signals.baseImages].join('\n').toLowerCase();
  const hit = (ms: string[] = []) => ms.some(m => haystack.includes(m.toLowerCase()));
  const markerHit = (p: Profile) => hit(p.detect.markers);
  const cautious = profiles.find(p => p.stance === 'patch-and-harden-only' && markerHit(p));
  if (cautious) return cautious;

  const repos = signals.baseImages.map(repoName);
  const pick = (ps: Profile[]) => {
    let best: Profile | null = null, bestScore = 0;
    for (const p of ps) {
      const score = (p.detect.files ?? []).filter(f => signals.files.includes(f)).length
        + 2 * (p.detect.baseImages ?? []).filter(b => repos.includes(b.toLowerCase())).length
        + (markerHit(p) ? 1 : 0);
      if (score > bestScore) { best = p; bestScore = score; }
    }
    return best;
  };
  // Exclusions choose between candidates; when they rule out every one, the plain score decides (first profile wins a tie).
  // That fallback ties dotnet-web with dotnet-worker (ASP.NET FrameworkReference on a plain SDK); dotnet-web wins only by file order
  // (loadProfiles sorts) and the strict > in pick. test-real-profiles pins it: a new profile sorting between them must keep that test green.
  return pick(profiles.filter(p => !hit(p.detect.excludeMarkers))) ?? pick(profiles);
}
