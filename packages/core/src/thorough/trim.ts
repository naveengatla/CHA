import { run, Runner } from '../docker/run';
import type { Pkg } from '../understand/scan';
import type { Profile } from '../knowledge/profiles';
import type { OwnerContext } from './context';
import { LOCKED_DOWN } from './behavior';

const PKG_NAME = /^[a-z0-9][a-z0-9+.-]+$/;
/** Debian Essential packages (and apt itself): never purged, whatever a list says. */
const ESSENTIAL = new Set(['bash', 'dash', 'coreutils', 'util-linux', 'login', 'passwd', 'base-files', 'libc6', 'perl-base', 'debianutils', 'dpkg', 'apt']);
/** Debian Priority: required packages: never offered as "could remove". */
const REQUIRED = new Set(['sed', 'grep', 'tar', 'gzip', 'findutils', 'mawk', 'debconf', 'base-passwd', 'hostname', 'init-system-helpers', 'ncurses-base',
  'ncurses-bin', 'sysvinit-utils', 'bsdutils', 'diffutils', 'libc-bin', 'gpgv', 'debian-archive-keyring', 'tzdata',
  // Debian 13 splits: required in trixie, or the base of every TLS connection (the locked-down run cannot show outside TLS in use).
  'login.defs', 'mount', 'sqv', 'gnu-coreutils', 'rust-coreutils', 'coreutils-from-uutils', 'coreutils-from-gnu', 'ca-certificates', 'openssl', 'openssl-provider-legacy',
  'p11-kit', 'p11-kit-modules', 'netbase', 'locales', 'procps', 'media-types']);
const isRoot =(u: string) => /^(root|0)(:|$)/.test(u);

/** Why trimming cannot run on this runtime, or null for Debian/Ubuntu (apt). */
export function trimSkipReason(distro: { id: string; version: string } | undefined): string | null {
  if (!distro) return 'the runtime\'s operating system is not known, and CHA only trims Debian/Ubuntu (apt) runtimes';
  return ['debian', 'ubuntu'].includes(distro.id.toLowerCase()) ? null : `the runtime is ${distro.id}, and CHA only trims Debian/Ubuntu (apt) runtimes`;
}

/**
 * Which packages to purge: only those on the profile's known-removable list that are installed, were not seen in use,
 * and whose condition holds. Other installed packages not seen in use are only listed (`couldRemove`: the owner decides).
 */
export function trimPlan(profile: Pick<Profile, 'removablePackages'> & Partial<Pick<Profile, 'alwaysKeep'>>, used: Set<string>, present: Pkg[], ctx: OwnerContext,
  /** Whether there is a HEALTHCHECK, or its text (packages named in it are kept). */ healthcheck: boolean | string):
  { remove: string[]; keep: { name: string; why: string }[]; couldRemove: string[] } {
  const debs = present.filter(p => p.type === 'deb');
  const installed = new Set(debs.map(p => p.name));
  const known = new Set(debs.filter(p => p.files?.length).map(p => p.name));
  const hcText = typeof healthcheck === 'string' ? healthcheck : '';
  // A whole word of the HEALTHCHECK text ("curl", not "healthcurl.js").
  const inHealthcheck = (name: string) => hcText.split(/[^\w.+-]+/).includes(name);
  // Debian package-name syntax only: the names go into a RUN line.
  const listed = (profile.removablePackages ?? []).filter(r => installed.has(r.name) && PKG_NAME.test(r.name));
  const remove: string[] = [], keep: { name: string; why: string }[] = [];
  for (const r of listed) {
    if (used.has(r.name)) keep.push({ name: r.name, why: 'seen in use during the run' });
    else if (ESSENTIAL.has(r.name)) keep.push({ name: r.name, why: 'essential package' });
    else if (!known.has(r.name)) keep.push({ name: r.name, why: 'its files are not known, so use could not be checked' });
    else if (inHealthcheck(r.name)) keep.push({ name: r.name, why: 'the HEALTHCHECK uses it' });
    else if (r.when === 'no-healthcheck-uses' && healthcheck) keep.push({ name: r.name, why: 'a HEALTHCHECK may use it' });
    else if (r.when === 'owner-no-shell' && ctx.needsShell !== false) keep.push({ name: r.name, why: 'removed only when the owner says the app needs no shell (needsShell: false)' });
    else remove.push(r.name);
  }
  const onList = new Set(listed.map(r => r.name));
  // what the profile says never to remove is never offered either ("ca-certificates (TLS)" names ca-certificates).
  const profileKeep = new Set((profile.alwaysKeep ?? []).join(' ').toLowerCase().split(/[^a-z0-9+.-]+/));
  const couldRemove = debs.filter(p => p.files?.length && !used.has(p.name) && !onList.has(p.name)
    && !ESSENTIAL.has(p.name) && !REQUIRED.has(p.name) && !profileKeep.has(p.name) && !p.name.startsWith('lib')).map(p => p.name);
  return { remove, keep, couldRemove: [...new Set(couldRemove)] };
}

/** `apt-get -s purge` each package in the slim image: a package whose purge would take anything else with it is not removed. */
export async function simulatePurge(image: string, names: string[], runner: Runner = run): Promise<{ safe: string[]; pullsOthers: { name: string; also: string[] }[] }> {
  const safe: string[] = [], pullsOthers: { name: string; also: string[] }[] = [];
  for (const name of names) {
    const r = await runner('docker', ['run', '--rm', '--network=none', ...LOCKED_DOWN, '--entrypoint', 'apt-get', image, '-s', 'purge', name], { timeoutMs: 60_000 });
    const gone = [...r.stdout.matchAll(/^(?:Purg|Remv)\s+([^\s:]+)/gm)].map(m => m[1]);
    const also = [...new Set(gone.filter(g => g !== name))];
    if (r.code !== 0 || !gone.includes(name)) pullsOthers.push({ name, also: ['(simulation failed)'] });
    else if (also.length) pullsOthers.push({ name, also });
    else safe.push(name);
  }
  return { safe, pullsOthers };
}

/** The slim runtime Dockerfile with the purge step in its last stage, before USER (the purge needs root). */
export function trimmedDockerfile(slimDockerfile: string, remove: string[]): string {
  for (const n of remove) if (!PKG_NAME.test(n)) throw new Error(`Not a Debian package name: "${n}".`);
  const lines = slimDockerfile.replace(/\n*$/, '').split('\n');
  const from = lines.map(l => /^FROM\s/i.test(l)).lastIndexOf(true);
  const users = lines.map((l, i) => (i > from && /^USER\s/i.test(l) ? i : -1)).filter(i => i >= 0);
  let at = users.length ? users[users.length - 1] : lines.length;
  if (users.length && lines[at - 1].startsWith('# CHA: run as')) at--;
  const step = `RUN apt-get purge -y ${remove.join(' ')} && rm -rf /var/lib/apt/lists/*`;
  // The user in effect at that point: the USER before the last one in this stage (none: the base's, usually root).
  const before = users.length > 1 ? lines[users[users.length - 2]].trim().split(/\s+/)[1] : undefined;
  lines.splice(at, 0, ...(before && !isRoot(before) ? ['USER root', step, `USER ${before}`] : [step]));
  return lines.join('\n') + '\n';
}
