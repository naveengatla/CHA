import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { run, Runner } from '../docker/run';

// Pinned by digest: Grype runs with network next to the saved app image, so a re-pushed tag must not change what runs.
export const SYFT_IMAGE = 'anchore/syft:v1.57.2@sha256:e97e20b6e6d1699c60296b66ab337941724f9bd06ac279d893eda89601fc4b2a';
export const GRYPE_IMAGE = 'anchore/grype:v0.122.1@sha256:661583704a253c0448ed63998b5ea2cd9d5a76ee71eedc4aed439b8ce3e93a1c';
const OS_TYPES = new Set(['deb', 'apk', 'rpm', 'alpm']);

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'negligible' | 'unknown';
export interface Pkg { name: string; version: string; type: string; purl?: string; /** Image layers (diff IDs) the package was found in. */ layers?: string[]; /** Files the package installed (Debian packages). */ files?: string[] }
export interface Finding { id: string; severity: Severity; pkg: string; version: string; type: string; fixedIn: string[]; layer: 'os' | 'app'; paths: string[] }
// layer 'os' = part of the image (OS packages and anything the base/runtime bundles); 'app' = the developer's own dependencies.
export interface ScanResult { packages: Pkg[]; distro?: { id: string; version: string }; findings: Finding[]; scanner: 'local' | 'container' }

function json(text: string, who: string): any {
  try { return JSON.parse(text); } catch { throw new Error(`${who} output was not valid JSON.`); }
}

export function parseSyft(text: string): { packages: Pkg[]; distro?: { id: string; version: string } } {
  const j = json(text, 'Syft');
  if (!Array.isArray(j?.artifacts)) throw new Error('Syft output had no package list.');
  const packages = j.artifacts.map((a: any) => {
    const layers = [...new Set((Array.isArray(a.locations) ? a.locations : []).map((l: any) => l?.layerID).filter(Boolean).map(String))] as string[];
    const files = (Array.isArray(a.metadata?.files) ? a.metadata.files : []).map((f: any) => f?.path).filter((p: unknown) => typeof p === 'string') as string[];
    return { name: String(a.name), version: String(a.version), type: String(a.type), ...(a.purl ? { purl: String(a.purl) } : {}), ...(layers.length ? { layers } : {}), ...(files.length ? { files } : {}) };
  });
  const distro = j.distro?.id ? { id: String(j.distro.id), version: String(j.distro.versionID ?? j.distro.version ?? '') } : undefined;
  return { packages, distro };
}

const SEVERITIES: Severity[] = ['critical', 'high', 'medium', 'low', 'negligible'];

export function parseGrype(text: string): Finding[] {
  const j = json(text, 'Grype');
  if (!Array.isArray(j?.matches)) throw new Error('Grype output had no match list.');
  return j.matches.map((m: any) => {
    const sev = String(m.vulnerability?.severity ?? '').toLowerCase() as Severity;
    const type = String(m.artifact?.type ?? '');
    return {
      id: String(m.vulnerability?.id), severity: SEVERITIES.includes(sev) ? sev : 'unknown',
      pkg: String(m.artifact?.name), version: String(m.artifact?.version), type,
      fixedIn: Array.isArray(m.vulnerability?.fix?.versions) ? m.vulnerability.fix.versions.map(String) : [],
      layer: OS_TYPES.has(type) ? 'os' : 'app',
      paths: Array.isArray(m.artifact?.locations) ? m.artifact.locations.map((l: any) => String(l.path)) : [],
    };
  });
}

/**
 * App findings: language packages the Dockerfile added on top of its base image (found in a layer the base does not have),
 * wherever they were installed (site-packages, node_modules…). Without layer data: files under the app folders (WORKDIR).
 */
export function classifyFindings(findings: Finding[], appDirs: string[], layerInfo?: { packages: Pkg[]; baseLayers: string[] }): Finding[] {
  const dirs = appDirs.filter(d => d && d !== '/').map(d => d.replace(/\/+$/, '') + '/');
  const base = new Set(layerInfo?.baseLayers ?? []);
  const where = new Map((layerInfo?.packages ?? []).filter(p => p.layers?.length).map(p => [`${p.name}@${p.version}`, p.layers!]));
  return findings.map((f): Finding => {
    if (OS_TYPES.has(f.type)) return { ...f, layer: 'os' };
    const layers = base.size ? where.get(`${f.pkg}@${f.version}`) : undefined;
    if (layers) return { ...f, layer: layers.some(l => !base.has(l)) ? 'app' : 'os' };
    // No layer data and no app folder: say "image", never blame the developer's dependencies for what the base shipped.
    if (dirs.length === 0 || f.paths.length === 0) return { ...f, layer: 'os' };
    return { ...f, layer: f.paths.some(p => dirs.some(d => p.startsWith(d))) ? 'app' : 'os' };
  });
}

// A selection aid, not a risk assessment.
const WEIGHT: Record<Severity, number> = { critical: 10, high: 5, medium: 2, low: 0.5, negligible: 0, unknown: 0 };
export const weightedRisk = (f: Finding[]) => f.reduce((sum, x) => sum + WEIGHT[x.severity], 0);

const bind = (src: string, dst: string, ro = true) => ['--mount', `type=bind,source=${src},target=${dst}${ro ? ',readonly' : ''}`];

const DAY = 86_400_000;

/** Scan results shared by every project on this machine (keyed by image layers). */
export const SHARED_CACHE_DIR = path.join(os.homedir(), '.cha', 'scan-cache');
let sharedDir = SHARED_CACHE_DIR;
export const cacheDir = () => sharedDir;
/** For tests: keep them out of the real home folder. */
export const setCacheDir = (dir: string) => { sharedDir = dir; };

/** Scan-cache key from the image's layers: identical content gets the same key even when the image ID changes (containerd store). */
export const layersKey = (layers: string[]) => 'layers-' + createHash('sha256').update(layers.join('\n')).digest('hex');
let queue: Promise<unknown> = Promise.resolve();

/**
 * Scan an image (SBOM + vulnerabilities). Scans run one at a time: parallel Grype runs share one
 * vulnerability database and block or break each other. `cache`: reuse a result for the same image ID
 * for a day (the vulnerability data changes daily, the image does not).
 */
export function scanImage(image: string, opts: { runner?: Runner; workDir: string; cache?: { dir: string; key: string } }): Promise<ScanResult> {
  const file = opts.cache && path.join(opts.cache.dir, opts.cache.key.replace(/[^\w.-]/g, '-') + '.json');
  // The SBOM is kept next to the cached result, so a reused scan still leaves sbom.json in the work folder (evidence pack).
  const sbom = file && file.replace(/\.json$/, '.sbom.json'), workSbom = path.join(opts.workDir, 'sbom.json');
  if (file && fs.existsSync(file) && Date.now() - fs.statSync(file).mtimeMs < DAY) {
    try {
      const r = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (fs.existsSync(sbom!)) { fs.mkdirSync(opts.workDir, { recursive: true }); fs.copyFileSync(sbom!, workSbom); }
      return Promise.resolve(r);
    } catch { /* unreadable: scan again */ }
  }
  // Written and pruned inside the queue, so the prune never runs while this process scans.
  const next = queue.then(async () => {
    const r = await scanNow(image, { ...opts, markerDir: opts.cache?.dir });
    if (file) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(r));
      try { if (fs.existsSync(workSbom)) fs.copyFileSync(workSbom, sbom!); } catch { /* a missing cached SBOM only costs a rescan later */ }
      try { pruneScanCache(opts.cache!.dir); } catch { /* a full cache only costs disk space */ }
    }
    return r;
  });
  queue = next.catch(() => undefined);
  return next;
}

/**
 * Keeps the scan cache bounded: removes cached results (`*.json`, `*.sbom.json`) older than `maxAgeMs`, then the oldest until the rest
 * fit in `maxBytes`. Only plain .json files directly in `dir`: never the Grype markers, a run key, folders or anything outside.
 */
export function pruneScanCache(dir: string, o = { maxAgeMs: 30 * DAY, maxBytes: 500_000_000 }): void {
  let files: { f: string; t: number; n: number }[];
  try {
    files = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && e.name.endsWith('.json'))
      .map(e => { const f = path.join(dir, e.name), s = fs.statSync(f); return { f, t: s.mtimeMs, n: s.size }; });
  } catch { return; }   // no cache yet
  let total = files.reduce((sum, x) => sum + x.n, 0);
  const now = Date.now();
  for (const x of files.sort((a, b) => a.t - b.t)) {
    if (now - x.t <= o.maxAgeMs && total <= o.maxBytes) break;
    try { fs.rmSync(x.f); total -= x.n; } catch { /* in use or gone: try next time */ }
  }
}

async function scanNow(image: string, opts: { runner?: Runner; workDir: string; markerDir?: string }): Promise<ScanResult> {
  const runner = opts.runner ?? run;
  const must = (r: { code: number; stderr: string; timedOut?: boolean }, what: string) => {
    if (r.code === 0) return;
    const why = r.timedOut ? 'it took too long and was stopped'
      : r.stderr.trim().split('\n').slice(-3).join(' ') || 'no error text (another scan may hold the vulnerability database; try again)';
    throw new Error(`${what} failed: exit code ${r.code}, ${why}`);
  };

  // The vulnerability DB is checked for updates at most once a day: a fresh marker (one per scanner, they use different databases) turns the check off.
  const db = (kind: 'local' | 'container') => {
    const marker = opts.markerDir && path.join(opts.markerDir, `grype-db-checked-${kind}`);
    return {
      fresh: !!marker && fs.existsSync(marker) && Date.now() - fs.statSync(marker).mtimeMs < DAY,
      touch() { if (marker) { fs.mkdirSync(path.dirname(marker), { recursive: true }); fs.writeFileSync(marker, new Date().toISOString()); } },
      clear() { if (marker) fs.rmSync(marker, { force: true }); },
    };
  };
  // Run Grype; when updates were skipped and it fails (no database yet), retry once with updates on. Marker only after a run that checked.
  const grype = async (kind: 'local' | 'container', go: (skipUpdate: boolean) => ReturnType<Runner>) => {
    const m = db(kind);
    let skip = m.fresh;
    let g = await go(skip);
    if (g.code !== 0 && skip && !g.timedOut) { m.clear(); skip = false; g = await go(false); }
    // A stuck database update must not end a Deep run: scan with the database already here (Grype itself refuses one that is too old).
    else if (g.timedOut && !skip) { skip = true; g = await go(true); }
    must(g, 'Grype');
    if (!skip) m.touch();
    return g;
  };

  const local = await runner('syft', [image, '-o', 'json', '-q'], { timeoutMs: 600_000, maxBytes: 256 * 1024 * 1024 });
  if (!local.notFound) {
    must(local, 'Syft');
    const sbomPath = path.join(opts.workDir, 'sbom.json');
    fs.mkdirSync(opts.workDir, { recursive: true });
    fs.writeFileSync(sbomPath, local.stdout);
    const g = await grype('local', skip => runner('grype', [`sbom:${sbomPath}`, '-o', 'json', '-q'], { timeoutMs: 600_000, maxBytes: 256 * 1024 * 1024, ...(skip ? { env: { GRYPE_DB_AUTO_UPDATE: 'false' } } : {}) }));
    return { ...parseSyft(local.stdout), findings: parseGrype(g.stdout), scanner: 'local' };
  }

  // No local scanners: save the image to a tar and scan it inside pinned scanner containers.
  // Only the work folder is mounted; the Docker socket never is.
  const dir = path.resolve(opts.workDir);
  // Killing the docker client does not stop its container on Windows: a stuck scanner would keep the shared database busy for the next scan.
  const scanner = async (args: string[]) => {
    const name = `cha-scan-${randomUUID().slice(0, 8)}`;
    const r = await runner('docker', ['run', '--rm', '--name', name, ...args], { timeoutMs: 600_000, maxBytes: 256 * 1024 * 1024 });
    if (r.code !== 0) await runner('docker', ['rm', '-f', name], { timeoutMs: 30_000 });
    return r;
  };
  // docker reads --mount as comma-separated fields: a comma or quote in the path would add or change fields.
  if (/[,"\r\n]/.test(dir)) throw new Error(`The scanner containers cannot mount ${dir}: the folder path has a comma or quote. Install syft and grype, or move the project to a path without one.`);
  fs.mkdirSync(dir, { recursive: true });
  const tar = path.join(dir, 'image.tar');
  try {
  must(await runner('docker', ['image', 'save', '-o', tar, image], { timeoutMs: 600_000 }), 'Saving the image');
  const s = await scanner(['--network=none', ...bind(dir, '/in'), SYFT_IMAGE, 'docker-archive:/in/image.tar', '-o', 'json', '-q']);
  must(s, 'Syft');
  fs.writeFileSync(path.join(dir, 'sbom.json'), s.stdout);
  const g = await grype('container', skip => scanner([...bind(dir, '/in'), '--mount', 'type=volume,source=cha-grype-db,target=/cache',
    '-e', 'GRYPE_DB_CACHE_DIR=/cache', ...(skip ? ['-e', 'GRYPE_DB_AUTO_UPDATE=false'] : []), GRYPE_IMAGE, 'sbom:/in/sbom.json', '-o', 'json', '-q']));
  return { ...parseSyft(s.stdout), findings: parseGrype(g.stdout), scanner: 'container' };
  } finally {
    fs.rmSync(tar, { force: true });   // the saved image can be gigabytes: never leave it behind
  }
}
