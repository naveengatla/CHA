import fs from 'node:fs';
import path from 'node:path';
import { run, Runner, dockerAvailable, cancellable, throwIfCancelled } from '../docker/run';
import { parseDockerfile, findDockerfiles, ParsedDockerfile, textHash, SECRETISH } from './dockerfile';
import { readManifests } from './manifests';
import { scanImage, cacheDir, weightedRisk, classifyFindings, layersKey, Finding, Pkg } from './scan';
import { loadProfiles, matchProfile, Profile, WorkloadSignals } from '../knowledge/profiles';
import type { ScanSummary } from '../overview';
import type { FastInput } from '../fast';

export { SECRETISH } from './dockerfile';
export interface ImageInfo {
  ref: string; id: string; os: string; arch: string; sizeBytes: number; layers: number;
  user: string; workdir: string; ports: number[]; entrypoint: string[]; cmd: string[]; envNames: string[]; healthcheck: boolean;
  /** Layer diff IDs: the same content gives the same list even when the image ID changes. */
  layerIds?: string[];
  /** The OCI base-image label, when the image carries one (CHA's own builds do). */
  baseName?: string;
}

export interface UnderstandResult {
  root: string;
  dockerfilePath?: string;
  dockerfileText?: string;
  dockerfile?: ParsedDockerfile;
  finalBase?: string;
  image: ImageInfo;
  packages: Pkg[];
  distro?: { id: string; version: string };
  findings: { os: Finding[]; app: Finding[] };
  risk: number;
  profile: Profile | null;
  signals: WorkloadSignals;
  kind: 'service' | 'job';
  warnings: string[];
  workDir: string;
}

export interface UnderstandOptions {
  root: string;
  dockerfile?: string;     // relative to root; required when there are several
  image?: string;          // image-only target
  runner?: Runner;
  profiles?: Profile[];
  runId?: string;
  /** Short progress lines for long runs ("Building your image"); Verify adds which step of how many. */
  progress?: (message: string, at?: { step: number; total?: number }) => void;
  /** Keep the image CHA built (Thorough runs it next); otherwise it is removed after the scan. */
  keepImage?: boolean;
  /** Abort stops the run; CHA still removes what it built. */
  signal?: AbortSignal;
}

export const BASE_LABEL = 'org.opencontainers.image.base.name';

export function parseInspect(text: string): Omit<ImageInfo, 'ref'> {
  const j = JSON.parse(text)[0] ?? {};
  const c = j.Config ?? {};
  return {
    id: String(j.Id ?? ''), os: String(j.Os ?? ''), arch: String(j.Architecture ?? ''),
    sizeBytes: Number(j.Size ?? 0), layers: (j.RootFS?.Layers ?? []).length, layerIds: (j.RootFS?.Layers ?? []).map(String),
    user: c.User ? String(c.User) : 'root',
    workdir: String(c.WorkingDir ?? ''),
    ports: Object.keys(c.ExposedPorts ?? {}).map(p => parseInt(p, 10)).filter(Number.isFinite),
    entrypoint: c.Entrypoint ?? [], cmd: c.Cmd ?? [],
    envNames: (c.Env ?? []).map((e: string) => e.split('=')[0]),   // values can be secrets: never kept
    healthcheck: !!c.Healthcheck,
    ...(c.Labels?.[BASE_LABEL] ? { baseName: String(c.Labels[BASE_LABEL]) } : {}),
  };
}

/**
 * Write a Dockerfile for CHA's own build into the run folder, with a BuildKit per-Dockerfile ignore file
 * (<name>.dockerignore) = the project's .dockerignore + .cha, so CHA's output never ends up in the image.
 * `untrusted` (model-written or outside text): secret files are left out of the context too, after the project's own rules so they win.
 */
export function writeBuildFile(workDir: string, name: string, text: string, contextDir: string, proposedIgnore?: string, untrusted = false): string {
  fs.mkdirSync(workDir, { recursive: true });
  const file = path.join(workDir, name);
  fs.writeFileSync(file, text);
  // The project's own .dockerignore wins; otherwise the one CHA would add on Accept, so the checked build is the shipped build.
  const own = path.join(contextDir, '.dockerignore');
  const base = fs.existsSync(own) ? fs.readFileSync(own, 'utf8') : proposedIgnore ?? '';
  const ignore = (base.trim() ? base.trimEnd() + '\n' : '') + '.cha\n' + (untrusted ? SECRET_FILES.join('\n') + '\n' : '');
  fs.writeFileSync(file + '.dockerignore', ignore);
  return file;
}

/** Never in the build context of a model-written candidate: its own CMD could read and print them. */
const SECRET_FILES = ['.env', '.env.*', '*.env', '*.pem', '*.key', 'id_rsa*', 'id_ed25519*', '.npmrc', '.pypirc', '.netrc', '.git', '.aws', '.ssh', '.docker',
  '**/.env', '**/.env.*', '**/*.env', '**/*.pem', '**/*.key', '**/id_rsa*', '**/id_ed25519*', '**/.npmrc', '**/.pypirc', '**/.netrc', '**/.git', '**/.docker', '**/.aws', '**/.ssh'];


export interface Project {
  dockerfilePath: string; dockerfileText: string; dockerfile: ParsedDockerfile;
  profile: Profile | null; signals: WorkloadSignals; user: string; warnings: string[];
}

/** Static read of a project's Dockerfile and manifests: no Docker needed. */
/** `text`: check a draft (e.g. an agent writing a new Dockerfile) instead of reading the file; it may not exist yet. */
export function readProject(o: { root: string; dockerfile?: string; profiles?: Profile[]; text?: string }): Project {
  const found = o.dockerfile ? [o.dockerfile] : o.text !== undefined ? ['Dockerfile'] : findDockerfiles(o.root);
  if (found.length === 0) throw new Error('No Dockerfile found in this folder. Point CHA at a Dockerfile or an image name.');
  if (found.length > 1) throw new Error(`Several Dockerfiles found (${found.join(', ')}). Choose which one CHA should look at.`);
  const dockerfilePath = path.join(o.root, found[0]);
  const dockerfileText = o.text ?? fs.readFileSync(dockerfilePath, 'utf8');
  const dockerfile = parseDockerfile(dockerfileText);
  if (dockerfile.stages.length === 0) throw new Error(`${found[0]} has no FROM line.`);
  const warnings: string[] = [];
  for (const s of dockerfile.stages) for (const i of s.instructions) {
    const name = i.args.split(/[= ]/)[0];
    if ((i.keyword === 'ARG' || i.keyword === 'ENV') && SECRETISH.test(name))
      warnings.push(`Secret-looking ${i.keyword} "${name}" (line ${i.line + 1}): build args and env values stay in the image history. Use a build secret instead.`);
  }
  const manifests = readManifests(path.dirname(dockerfilePath));
  const signals: WorkloadSignals = { files: manifests.files, baseImages: dockerfile.stages.filter(s => !s.fromStage).map(s => s.baseResolved), text: manifests.text };
  const final = dockerfile.stages[dockerfile.stages.length - 1];
  const user = [...final.instructions].reverse().find(i => i.keyword === 'USER')?.args ?? 'root';
  return { dockerfilePath, dockerfileText, dockerfile, profile: matchProfile(signals, o.profiles ?? loadProfiles()), signals, user, warnings };
}

/** fast()'s input for a project: the Dockerfile's own folder and name (so `<name>.dockerignore` counts), text, parse, workload and user. */
export const fastInput = (p: Project): FastInput => ({
  root: path.dirname(p.dockerfilePath), dockerfileName: path.basename(p.dockerfilePath), dockerfileText: p.dockerfileText, dockerfile: p.dockerfile, profile: p.profile, user: p.user,
});

export async function understand(o: UnderstandOptions): Promise<UnderstandResult> {
  const runner = cancellable(o.runner ?? run, o.signal);
  const status = await dockerAvailable(runner);
  if (!status.ok) throw new Error(status.message);

  const runId = o.runId ?? new Date().toISOString().replace(/[:.]/g, '-');
  const workDir = path.join(o.root, '.cha', 'runs', runId);
  // With an image, the folder's Dockerfile (if any) still tells the base and the workload.
  const project = o.image ? (() => { try { return readProject(o); } catch { return null; } })() : readProject(o);
  const warnings = [...(project?.warnings ?? [])];

  let ref = o.image;
  if (!ref) {
    ref = `cha-original:${runId}`;
    o.progress?.('Building your image (reuses the Docker build cache)');
    const file = writeBuildFile(workDir, 'Dockerfile.original', project!.dockerfileText, path.dirname(project!.dockerfilePath));
    const b = await runner('docker', ['build', '-f', file, '-t', ref, path.dirname(project!.dockerfilePath)], { timeoutMs: 30 * 60_000 });
    if (o.signal?.aborted) { await runner('docker', ['image', 'rm', '-f', ref], { timeoutMs: 60_000 }); throwIfCancelled(o.signal); }
    if (b.code !== 0) throw new Error(`Your Dockerfile did not build as it is: ${b.stderr.trim().split('\n').slice(-3).join(' ')}`);
  }
  const built = !o.image;
  const pulled: string[] = [];
  let done = false;
  let image: ImageInfo, scan: Awaited<ReturnType<typeof scanImage>>, baseLayers: string[] = [];
  const final = project?.dockerfile.stages[project.dockerfile.stages.length - 1];
  let base: string | undefined;
  try {
    let ins = await runner('docker', ['image', 'inspect', ref], { timeoutMs: 30_000 });
    if (ins.code !== 0 && o.image) {
      const p = await runner('docker', ['pull', ref], { timeoutMs: 15 * 60_000 });
      if (p.code !== 0) throw new Error(`Could not find or pull the image ${ref}.`);
      ins = await runner('docker', ['image', 'inspect', ref], { timeoutMs: 30_000 });
    }
    if (ins.code !== 0) throw new Error(`Could not inspect the image ${ref}.`);
    image = { ref, ...parseInspect(ins.stdout) };
    // A given image may not come from the folder's Dockerfile (a Verify winner, say): only its own label names its base.
    base = o.image ? image.baseName : final && !final.fromStage && !final.unresolved ? final.baseResolved : undefined;
    if (base?.startsWith('-')) base = undefined;   // docker would read it as an option
    o.progress?.('Scanning the image for packages and vulnerabilities (an unchanged image reuses its last scan)');
    const key = image.layerIds?.length ? layersKey(image.layerIds) : image.id;
    scan = await scanImage(ref, { runner, workDir, cache: { dir: cacheDir(), key } }).catch(e => { throwIfCancelled(o.signal); throw e; });
    throwIfCancelled(o.signal);
    // The base image's layers tell what the Dockerfile added (app dependencies) from what the base shipped.
    if (base) {
      let b = await runner('docker', ['image', 'inspect', base], { timeoutMs: 30_000 });
      // BuildKit keeps the bases it pulled out of the image list; pulling reuses the content it already has.
      if (b.code !== 0 && (await runner('docker', ['pull', '-q', base], { timeoutMs: 15 * 60_000 })).code === 0) {
        b = await runner('docker', ['image', 'inspect', base], { timeoutMs: 30_000 });
        if (b.code === 0) pulled.push(base);
      }
      throwIfCancelled(o.signal);
      if (b.code === 0) { try { baseLayers = parseInspect(b.stdout).layerIds ?? []; } catch { /* not JSON: path rule only */ } }
    }
    done = true;
  } finally {
    // Kept for Verify only when Scan finished: on an error or a cancel nobody else would remove it.
    if (built && (!o.keepImage || !done)) await runner('docker', ['image', 'rm', '-f', ref], { timeoutMs: 60_000 });
  }
  const appDirs = [image.workdir, ...(final?.instructions ?? []).filter(i => i.keyword === 'WORKDIR').map(i => i.args)];
  const classified = classifyFindings(scan.findings, appDirs, { packages: scan.packages, baseLayers });
  const findings = { os: classified.filter(f => f.layer === 'os'), app: classified.filter(f => f.layer === 'app') };

  const signals = project?.signals ?? { files: [], baseImages: [ref], text: '' };
  const profile = project ? project.profile : matchProfile(signals, o.profiles ?? loadProfiles());
  if (image.user === 'root' || image.user === '0') warnings.push('The container runs as root.');
  for (const p of pulled) warnings.push(`CHA pulled the base image ${p} to tell your dependencies from the base's (it may show as <none> in docker image ls). Remove it with: docker image rm ${p}`);
  // Ports only the base exposes, with the start command replaced: likely a job that inherited a server's EXPOSE.
  const all = project?.dockerfile.stages.flatMap(s => s.instructions) ?? [];
  const inherited = !!final && image.ports.length > 0 && !final.instructions.some(i => i.keyword === 'EXPOSE')
    && final.instructions.some(i => i.keyword === 'CMD' || i.keyword === 'ENTRYPOINT') && !all.some(i => i.keyword === 'EXPOSE');
  if (inherited) warnings.push(`Port ${image.ports.join(', ')} is exposed by the base image, not by your Dockerfile. If this is a batch job, check that the base image's own service does not start too.`);
  if (project && built) {
    const sev = (x: string) => new Set(scan.findings.filter(f => f.severity === x).map(f => f.id)).size;
    const summary: ScanSummary = { dockerfile: path.relative(o.root, project.dockerfilePath).split(path.sep).join('/'), when: new Date().toISOString(),
      sizeBytes: image.sizeBytes, critical: sev('critical'), high: sev('high'), user: image.user, textHash: textHash(project.dockerfileText) };
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, 'understand.json'), JSON.stringify(summary, null, 2));
  }

  return {
    root: o.root, dockerfilePath: project?.dockerfilePath, dockerfileText: project?.dockerfileText, dockerfile: project?.dockerfile,
    finalBase: base, image, packages: scan.packages, distro: scan.distro, findings, risk: weightedRisk(scan.findings),
    profile, signals, kind: image.ports.length > 0 && !inherited ? 'service' : 'job', warnings, workDir,
  };
}
