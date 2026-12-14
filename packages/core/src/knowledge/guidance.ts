import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PROFILE_DIR, Profile, loadProfiles, matchProfile } from './profiles';
import { readManifests } from '../understand/manifests';
import { parseDockerfile } from '../understand/dockerfile';

export interface Rule { id: string; at: 'build' | 'run'; rule: string; source: string }

export function loadRules(file: string = path.join(DEFAULT_PROFILE_DIR, '..', 'rules.json')): Rule[] {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const STANCE: Record<Profile['stance'], string> = {
  aggressive: 'minimal runtime: remove everything the app does not need',
  standard: 'standard: separate build and runtime, smallest runtime that fits',
  'patch-and-harden-only': 'patch and harden only: keep the framework image family (CUDA, framework images), no distroless swap, remove little. A CPU-only app on a plain python image is the exception: it moves to the same Python on -slim, keeping every package',
};

/** The workload profile for a stack name ("python", "pytorch") or a project folder (manifests + Dockerfile bases),. */
function pickProfile(o: { root?: string; stack?: string }, profiles: Profile[]): { p: Profile | null } {
  if (o.stack) {
    const s = o.stack.toLowerCase();
    const fields = (p: Profile) => [p.id, p.title, ...(p.detect.baseImages ?? []), ...(p.detect.files ?? [])].map(x => x.toLowerCase());
    return { p: profiles.find(p => (p.detect.baseImages ?? []).some(b => b.toLowerCase() === s))
      ?? profiles.find(p => fields(p).some(f => f.includes(s))) ?? null };
  }
  if (!o.root) return { p: null };
  const m = readManifests(o.root);
  const df = path.join(o.root, 'Dockerfile');
  const baseImages = fs.existsSync(df) ? parseDockerfile(fs.readFileSync(df, 'utf8')).stages.filter(s => !s.fromStage).map(s => s.baseResolved) : [];
  return { p: matchProfile({ files: m.files, text: m.text, baseImages }, profiles) };
}

// The version a project states, read only from the project's own files (never a lock file: its
// dependencies declare their own "engines"). Minimums count: the build must at least support them.
const VERSION_FROM: Record<string, [file: string | RegExp, re: RegExp][]> = {
  'node-web': [['package.json', /"engines"\s*:\s*\{[^}]*"node"\s*:\s*"[^"0-9]*(\d+)/], ['.nvmrc', /^v?(\d+)/], ['.node-version', /^v?(\d+)/]],
  'python-web': [['.python-version', /^(3\.\d+)/], ['pyproject.toml', /requires-python\s*=\s*"[^"0-9]*(3\.\d+)/]],
  'go-static': [['go.mod', /^go (1\.\d+)/m]],
  'java-service': [['pom.xml', /<maven\.compiler\.release>(\d+)/], ['pom.xml', /<java\.version>(\d+)/], ['pom.xml', /<maven\.compiler\.source>(?:1\.)?(\d+)/],
    [/^build\.gradle(\.kts)?$/, /javalanguageversion\.of\((\d+)\)/]],
  'dotnet-web': [[/\.(cs|fs)proj$/, /<targetframework>net(\d+)\.\d/]],
};

const newer = (a: string, b: string) => {   // a > b, numerically per part
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};

/** `minimum`: the project states a floor (">=20"), so CHA's newer default meets it and is used instead. */
function versionOf(p: Profile, root?: string): { value?: string; found: boolean; minimum?: string; fromDockerfile?: boolean } {
  let entries: string[] = [];
  try { if (root) entries = fs.readdirSync(root); } catch { /* no folder */ }
  for (const [file, re] of VERSION_FROM[p.id] ?? []) {
    for (const f of entries.filter(e => (typeof file === 'string' ? e === file : file.test(e)))) {
      const m = re.exec(fs.readFileSync(path.join(root!, f), 'utf8').slice(0, 200_000).toLowerCase());
      if (m && />\s*=?\s*v?[\d.]+$/.test(m[0]) && p.defaultVersion && newer(p.defaultVersion, m[1])) return { value: p.defaultVersion, found: true, minimum: m[1] };
      if (m) return { value: m[1], found: true };
    }
  }
  // else the version the Dockerfile's FROM already uses (python:3.12, node:22), as Quick harden keeps it.
  const df = root && entries.includes('Dockerfile') ? fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8') : '';
  for (const st of df ? parseDockerfile(df).stages.filter(x => !x.fromStage).reverse() : []) {
    const tag = st.baseResolved.split('@')[0].split('/').pop()!.split(':')[1] ?? '';
    const m = (p.versionRule === 'minor' ? /^(\d+\.\d+)/ : /^(\d+)/).exec(tag);
    if (m) return { value: m[1], found: true, fromDockerfile: true };
  }
  return { value: p.defaultVersion, found: false };
}

/** Everything CHA knows that applies when someone (or an agent) writes or edits a Dockerfile for this workload. */
export function guidance(o: { root?: string; stack?: string; profiles?: Profile[]; rules?: Rule[] }): string {
  const { p } = pickProfile(o, o.profiles ?? loadProfiles());
  const rules = o.rules ?? loadRules();
  const L: string[] = [];
  const rule = (r: Rule) => `- ${r.id} ${r.rule} (${r.source})`;
  if (p) {
    const v = versionOf(p, o.root);
    const fill = (t: string) => t.replace(/\{(major|minor)\}/g, (_, k) => (v.value ? (k === 'major' ? v.value.split('.')[0] : v.value) : `<your ${k} version>`));
    const distroless = p.runtimeBases.distroless && p.stance !== 'patch-and-harden-only'
      && (!p.distrolessVersions || !v.value || p.distrolessVersions.includes(v.value.split('.')[0]) || p.distrolessVersions.includes(v.value));
    L.push(`# CHA guidance: ${p.title}`, `Approach: ${STANCE[p.stance]}.`, '', '## Base images');
    if (p.buildBase) L.push(`- Build stage: ${fill(p.buildBase)}`);
    if (distroless) L.push(`- Runtime (distroless, preferred): ${fill(p.runtimeBases.distroless!)}`);
    if (p.runtimeBases.slim) L.push(`- Runtime${p.stance === 'patch-and-harden-only' ? '' : ' (slim, when distroless does not fit)'}: ${fill(p.runtimeBases.slim)}`);
    if (p.runtimeBases.dhi) L.push(`- Runtime (Docker Hardened Images, needs docker login dhi.io): ${fill(p.runtimeBases.dhi)}`);
    if (p.runtimeBases.dhiMl) L.push(`- Runtime (Docker Hardened Images, needs docker login dhi.io; use the app's own framework and CUDA versions): ${p.runtimeBases.dhiMl.pytorch} for PyTorch, ${p.runtimeBases.dhiMl.cuda} for CUDA only`);
    const target = p.defaultVersion;
    const eol = v.value && (p.endOfLife?.[v.value] ?? p.endOfLife?.[v.value.split('.')[0]]);
    const said = p.stance === 'patch-and-harden-only' ? 'Keep the framework and CUDA versions the app was built with.'
      : !v.value ? 'No version found in the project: use the newest stable release.'
      : v.minimum ? `The project asks for at least ${v.minimum}, so the bases use ${v.value}, CHA's current default.`
      : eol ? `The bases use ${v.value} because the project ${v.fromDockerfile ? 'Dockerfile asks' : 'files ask'} for it, but ${v.value} reached end of life on ${eol}. Plan the move to ${target ?? 'a supported version'}: change the version in the project files, test, then use the ${target ?? 'newer'} images.`
      : v.fromDockerfile ? `Version ${v.value} comes from the Dockerfile's FROM line (no version in the other project files).` : v.found ? `Version ${v.value} comes from the project files.` : `No version found in the project: CHA suggests ${v.value}.`;
    L.push(`- Versions: ${said} Keep the app's ${p.versionRule} version; pin by digest.${p.distrolessVersions ? ` Distroless ships only: ${p.distrolessVersions.join(', ')}.` : ''}`);
    L.push('', '## Never remove', ...p.alwaysKeep.map(k => `- ${k}`));
    L.push('', '## Safe to remove from the runtime image', ...p.knownRemovable.map(r => `- ${r.name}: ${r.reason}${r.unsafeWhen ? ` (not safe when ${r.unsafeWhen})` : ''}`));
    if (p.removablePackages?.length) L.push(`- Debian packages to drop from a slim runtime (apt-get purge): ${p.removablePackages.map(r => r.name).join(', ')}`);
    if (p.notes?.length) L.push('', '## Notes', ...p.notes.map(n => `- ${n}`));
  } else {
    L.push('# CHA guidance', 'No workload profile matched, so only the general rules apply. Change as little as possible.');
  }
  const build = rules.filter(r => r.at === 'build' && (!p || p.hardening.includes(r.id) || r.id === 'G9'));
  L.push('', '## Dockerfile rules', p ? '(Rule numbers not listed here do not apply to this workload.)' : '', ...build.map(rule));
  L.push('', '## Runtime settings to recommend (docker run / Kubernetes)', ...rules.filter(r => r.at === 'run').map(rule));
  L.push('', '## Check the result',
    'After writing or editing the Dockerfile, call the cha_quick_harden tool with the folder and dockerfileText set to the draft: it lists anything these rules would still change.',
    'For evidence (build, run side by side, scan), call cha_deep_harden on the saved Dockerfile.');
  return L.join('\n');
}
